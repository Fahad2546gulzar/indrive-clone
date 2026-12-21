# inDrive Web Clone
Roles: **customer** (requests a ride and names a price), **rider** (driver, sends offers), **admin**.

## Setup
1. Create a free cluster at https://cloud.mongodb.com, add a database user, and allow your IP under Network Access.
2. `cp .env.example .env` and paste your Atlas connection string into `MONGO_URI`.
3. `npm install && npm start` then open http://localhost:3000

Default admin (auto-created on first start): username `admin`, password `admin`. Change it in Admin → Settings.

## Flow
Customer clicks map for A/B and offers a price → riders see it live and send offers → customer accepts one →
chat (Socket.io) + rider's live location on the customer's map → rider starts/completes the trip.

## Admin abilities
Stats dashboard, view/block/unblock/delete customers and riders, view all rides, cancel any active ride,
read ride chat transcripts, export customers/riders/rides as CSV, change admin password.
Maps use Leaflet + OpenStreetMap (no API key needed).
