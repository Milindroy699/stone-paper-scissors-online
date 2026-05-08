# Stone Paper Scissors Online

Mobile-first realtime Stone Paper Scissors MVP.

## Local Run

```bash
npm start
```

Open `http://127.0.0.1:3000`.

## Recommended Deployment

Deploy the whole app as a single Node web service on Render.

This project uses WebSockets for multiplayer rooms. Vercel Functions do not support acting as a WebSocket server, so Vercel is not a good fit for the current architecture.

### Render

1. Push this project to GitHub.
2. In Render, create a new Blueprint or Web Service from the repo.
3. Render can use `render.yaml`.
4. Start command: `npm start`.
5. Health check path: `/api/health`.

The app reads `PORT` from the host automatically.
