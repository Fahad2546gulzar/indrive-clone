require('dns').setServers(['8.8.8.8', '1.1.1.1']);
require('dotenv').config();
const express = require('express'), http = require('http'), path = require('path');
const { Server } = require('socket.io'), mongoose = require('mongoose');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const app = express(), server = http.createServer(app), io = new Server(server);
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let dbReady;
function connectDB() {
  dbReady ||= (async () => {
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000 });
    if (!(await User.findOne({ username: 'admin' })))
      await User.create({ username: 'admin', password: await bcrypt.hash('admin', 10), name: 'Administrator', role: 'admin' });
  })().catch(e => { dbReady = null; throw e; });
  return dbReady;
}
app.use('/api', async (req, res, next) => {
  try { await connectDB(); next(); }
  catch (e) { console.error('MongoDB connection failed:', e.message); res.status(500).json({ error: 'Database connection failed' }); }
});

/* ---------- Models ---------- */
const OID = mongoose.Schema.Types.ObjectId;
const User = mongoose.model('User', new mongoose.Schema({
  username: { type: String, unique: true, required: true, lowercase: true, trim: true },
  password: String, name: String, phone: String,
  role: { type: String, enum: ['customer', 'rider', 'admin'] },
  vehicle: String, plate: String, blocked: { type: Boolean, default: false }
}, { timestamps: true }));
const pt = { lat: Number, lng: Number, address: String };
const Ride = mongoose.model('Ride', new mongoose.Schema({
  customer: { type: OID, ref: 'User' }, rider: { type: OID, ref: 'User' },
  pickup: pt, dropoff: pt, offerPrice: Number, finalPrice: Number,
  status: { type: String, default: 'requested' }, // requested|accepted|started|completed|cancelled
  offers: [{ rider: OID, riderName: String, vehicle: String, plate: String, price: Number }],
  cancelledBy: String, cancelReason: String,
  messages: [{ from: OID, name: String, role: String, text: String, at: { type: Date, default: Date.now } }]
}, { timestamps: true }));

/* ---------- Helpers ---------- */
const ACTIVE = ['requested', 'accepted', 'started'];
const sign = u => jwt.sign({ id: u._id }, SECRET, { expiresIn: '7d' });
const pub = u => ({ id: u._id, username: u.username, name: u.name, role: u.role, phone: u.phone, vehicle: u.vehicle, plate: u.plate });
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.message }));
const fail = (m, c = 400) => { const e = new Error(m); e.code = c; throw e; };
const auth = (...roles) => async (req, res, next) => {
  try {
    const { id } = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET);
    const u = await User.findById(id);
    if (!u || u.blocked) return res.status(401).json({ error: 'Account unavailable or blocked' });
    if (roles.length && !roles.includes(u.role)) return res.status(403).json({ error: 'Forbidden' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Please log in' }); }
};
const populate = q => q.populate('customer', 'name phone username').populate('rider', 'name phone vehicle plate username');
const poke = r => io.to(['riders', 'admins', 'user:' + r.customer, ...(r.rider ? ['user:' + r.rider] : [])]).emit('ride:update', { id: r._id });
const csv = (rows, cols) => [cols.map(c => c[0]).join(','), ...rows.map(r => cols.map(c => '"' + String(c[1](r) ?? '').replace(/"/g, '""') + '"').join(','))].join('\n');

/* ---------- Auth ---------- */
app.post('/api/register', wrap(async (req, res) => {
  const { username, password, name, phone, role, vehicle, plate } = req.body;
  if (!['customer', 'rider'].includes(role)) fail('Choose customer or rider');
  if (!username || !password || password.length < 4 || !name) fail('Name, username and a password of 4+ characters are required');
  if (role === 'rider' && !vehicle) fail('Riders must add their vehicle');
  if (await User.findOne({ username: username.toLowerCase() })) fail('Username already taken');
  const u = await User.create({ username, name, phone, role, vehicle, plate, password: await bcrypt.hash(password, 10) });
  res.json({ token: sign(u), user: pub(u) });
}));
app.post('/api/login', wrap(async (req, res) => {
  const u = await User.findOne({ username: String(req.body.username || '').toLowerCase() });
  if (!u || !(await bcrypt.compare(req.body.password || '', u.password))) fail('Wrong username or password');
  if (u.blocked) fail('This account is blocked. Contact support.');
  res.json({ token: sign(u), user: pub(u) });
}));

/* ---------- Rides (customer & rider) ---------- */
app.post('/api/rides', auth('customer'), wrap(async (req, res) => {
  const { pickup, dropoff, offerPrice } = req.body;
  if (!pickup?.lat || !dropoff?.lat || !(offerPrice > 0)) fail('Set pickup, drop-off and your price');
  if (await Ride.findOne({ customer: req.user._id, status: { $in: ACTIVE } })) fail('You already have an active ride');
  const r = await Ride.create({ customer: req.user._id, pickup, dropoff, offerPrice });
  poke(r); res.json(r);
}));
app.get('/api/rides/open', auth('rider'), wrap(async (req, res) => {
  res.json(await populate(Ride.find({ status: 'requested' }).select('-messages').sort('-createdAt')));
}));
app.get('/api/rides/mine', auth('customer', 'rider'), wrap(async (req, res) => {
  const f = req.user.role === 'customer' ? { customer: req.user._id } : { rider: req.user._id };
  res.json(await populate(Ride.find(f).select('-messages').sort('-createdAt').limit(50)));
}));
app.post('/api/rides/:id/offer', auth('rider'), wrap(async (req, res) => {
  const r = await Ride.findById(req.params.id), price = Number(req.body.price);
  if (!r || r.status !== 'requested') fail('Ride is no longer open');
  if (!(price > 0)) fail('Enter a valid price');
  if (await Ride.findOne({ rider: req.user._id, status: { $in: ['accepted', 'started'] } })) fail('Finish your current ride first');
  r.offers = r.offers.filter(o => !o.rider.equals(req.user._id));
  r.offers.push({ rider: req.user._id, riderName: req.user.name, vehicle: req.user.vehicle, plate: req.user.plate, price });
  await r.save(); poke(r); res.json({ ok: true });
}));
app.post('/api/rides/:id/accept', auth('customer'), wrap(async (req, res) => {
  const r = await Ride.findOne({ _id: req.params.id, customer: req.user._id });
  if (!r || r.status !== 'requested') fail('Ride is no longer open');
  const o = r.offers.id(req.body.offerId); if (!o) fail('Offer not found');
  Object.assign(r, { rider: o.rider, finalPrice: o.price, status: 'accepted' });
  await r.save(); poke(r); res.json({ ok: true });
}));
app.post('/api/rides/:id/status', auth('rider'), wrap(async (req, res) => {
  const r = await Ride.findOne({ _id: req.params.id, rider: req.user._id });
  const next = { accepted: 'started', started: 'completed' }[r?.status];
  if (!next || req.body.status !== next) fail('Invalid status change');
  r.status = next; await r.save(); poke(r); res.json({ ok: true });
}));
app.post('/api/rides/:id/cancel', auth('customer', 'rider', 'admin'), wrap(async (req, res) => {
  const r = await Ride.findById(req.params.id);
  const mine = r && (r.customer.equals(req.user._id) || r.rider?.equals(req.user._id));
  if (!r || (req.user.role !== 'admin' && !mine)) fail('Ride not found');
  if (!ACTIVE.includes(r.status)) fail('Ride already finished');
  Object.assign(r, { status: 'cancelled', cancelledBy: req.user.role, cancelReason: req.body.reason || '' });
  await r.save(); poke(r); res.json({ ok: true });
}));
app.get('/api/rides/:id/messages', auth(), wrap(async (req, res) => {
  const r = await Ride.findById(req.params.id);
  const ok = r && (req.user.role === 'admin' || r.customer.equals(req.user._id) || r.rider?.equals(req.user._id));
  if (!ok) fail('Not allowed', 403); res.json(r.messages);
}));

/* ---------- Admin ---------- */
const admin = auth('admin');
app.get('/api/admin/stats', admin, wrap(async (req, res) => {
  const [customers, riders, rides, active, completed, cancelled, rev] = await Promise.all([
    User.countDocuments({ role: 'customer' }), User.countDocuments({ role: 'rider' }), Ride.countDocuments(),
    Ride.countDocuments({ status: { $in: ACTIVE } }), Ride.countDocuments({ status: 'completed' }), Ride.countDocuments({ status: 'cancelled' }),
    Ride.aggregate([{ $match: { status: 'completed' } }, { $group: { _id: null, t: { $sum: '$finalPrice' } } }])]);
  res.json({ customers, riders, rides, active, completed, cancelled, revenue: rev[0]?.t || 0 });
}));
app.get('/api/admin/users', admin, wrap(async (req, res) => {
  const users = await User.find({ role: req.query.role }).select('-password').sort('-createdAt').lean();
  const key = req.query.role === 'rider' ? 'rider' : 'customer';
  const counts = await Ride.aggregate([{ $group: { _id: '$' + key, n: { $sum: 1 } } }]);
  const m = Object.fromEntries(counts.map(c => [String(c._id), c.n]));
  res.json(users.map(u => ({ ...u, rides: m[String(u._id)] || 0 })));
}));
app.post('/api/admin/users/:id/block', admin, wrap(async (req, res) => {
  const u = await User.findOne({ _id: req.params.id, role: { $ne: 'admin' } }); if (!u) fail('User not found');
  u.blocked = !u.blocked; await u.save(); res.json({ blocked: u.blocked });
}));
app.delete('/api/admin/users/:id', admin, wrap(async (req, res) => {
  const u = await User.findOneAndDelete({ _id: req.params.id, role: { $ne: 'admin' } }); if (!u) fail('User not found');
  await Ride.updateMany({ [u.role]: u._id, status: { $in: ACTIVE } }, { status: 'cancelled', cancelledBy: 'admin', cancelReason: 'User removed' });
  res.json({ ok: true });
}));
app.get('/api/admin/rides', admin, wrap(async (req, res) => {
  res.json(await populate(Ride.find(req.query.status ? { status: req.query.status } : {}).select('-messages').sort('-createdAt').limit(500)));
}));
app.post('/api/admin/password', admin, wrap(async (req, res) => {
  if (!req.body.password || req.body.password.length < 4) fail('Password must be 4+ characters');
  req.user.password = await bcrypt.hash(req.body.password, 10); await req.user.save(); res.json({ ok: true });
}));
app.get('/api/admin/export/:type', admin, wrap(async (req, res) => {
  const t = req.params.type, d = x => x ? new Date(x).toISOString() : '';
  let out;
  if (t === 'customers' || t === 'riders') {
    const users = await User.find({ role: t.slice(0, -1) }).lean();
    out = csv(users, [['id', u => u._id], ['name', u => u.name], ['username', u => u.username], ['phone', u => u.phone], ['vehicle', u => u.vehicle], ['plate', u => u.plate], ['blocked', u => u.blocked], ['joined', u => d(u.createdAt)]]);
  } else if (t === 'rides') {
    const rs = await populate(Ride.find().select('-messages').lean());
    out = csv(rs, [['id', r => r._id], ['status', r => r.status], ['customer', r => r.customer?.name], ['rider', r => r.rider?.name], ['pickup', r => r.pickup.address], ['dropoff', r => r.dropoff.address], ['offered', r => r.offerPrice], ['final', r => r.finalPrice], ['cancelledBy', r => r.cancelledBy], ['reason', r => r.cancelReason], ['created', r => d(r.createdAt)]]);
  } else fail('Unknown export');
  res.type('text/csv').attachment(t + '.csv').send(out);
}));

/* ---------- Socket.io (chat + live location) ---------- */
io.use(async (s, next) => {
  try {
    await connectDB();
    const { id } = jwt.verify(s.handshake.auth.token, SECRET);
    const u = await User.findById(id); if (!u || u.blocked) throw 0;
    s.user = u; next();
  } catch { next(new Error('auth')); }
});
io.on('connection', s => {
  const u = s.user;
  s.join('user:' + u._id);
  if (u.role === 'rider') s.join('riders');
  if (u.role === 'admin') s.join('admins');
  const part = r => r && [r.customer, r.rider].some(x => x && x.equals(u._id));
  s.on('ride:join', async id => { const r = await Ride.findById(id); if (u.role === 'admin' || part(r)) s.join('ride:' + id); });
  s.on('chat:send', async ({ rideId, text }, cb) => {
    const reply = x => typeof cb === 'function' && cb(x);
    if (!text?.trim()) return;
    const r = await Ride.findById(rideId);
    if (!part(r)) return reply({ error: 'You are not part of this ride' });
    if (!['accepted', 'started'].includes(r.status)) return reply({ error: 'Chat is only available during an active ride' });
    s.join('ride:' + rideId);
    const m = { from: u._id, name: u.name, role: u.role, text: text.trim().slice(0, 500), at: new Date() };
    r.messages.push(m); await r.save();
    io.to('ride:' + rideId).emit('chat:msg', { rideId, ...m });
    reply({ ok: true });
  });
  s.on('loc:update', ({ rideId, lat, lng }) => {
    if (u.role === 'rider' && s.rooms.has('ride:' + rideId)) io.to('ride:' + rideId).emit('loc', { rideId, lat, lng });
  });
});

/* ---------- Boot ---------- */
if (!process.env.VERCEL) server.listen(process.env.PORT || 3000, () => console.log('Running on port ' + (process.env.PORT || 3000)));
module.exports = server;
