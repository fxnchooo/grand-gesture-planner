# Grand Gesture Planner — Consumer-Ready Live Version

This version removes API-key setup for normal users.

Users only visit the website and fill out the questionnaire. The Google Places API key lives on the backend as an environment variable.

## Architecture

```text
User browser
  → public/index.html
  → POST /api/plan
  → Google Places API Text Search (server-side)
  → scoring + plan generation
  → frontend displays live recommendations
```

## Why this is better

- Consumers do not need to enter an API key.
- The API key is not exposed in the browser.
- The backend controls what kinds of place searches are allowed.
- The app can add rate limiting, caching, cost controls, and source transparency.
- The app can be deployed as one clean website.

## Deploy on Vercel

1. Create a Vercel account.
2. Create a new project from this folder/repository.
3. In Project Settings → Environment Variables, add:

```text
GOOGLE_MAPS_API_KEY=your_key_here
```

4. Enable these APIs in Google Cloud:
   - Places API
   - Maps JavaScript API is not required for this version unless you later add an interactive map.
5. Deploy.

After deployment, users just open the site. No setup for them.

## Local development

Install Vercel CLI or use npm:

```bash
npm install
npm run dev
```

Then open the local URL shown by Vercel.

You also need a local environment variable. Create `.env.local`:

```text
GOOGLE_MAPS_API_KEY=your_key_here
```

## Security notes

This version already avoids exposing the Google key in the frontend. For production, add:

- proper authentication or anonymous session limits
- stronger rate limiting using Redis/Upstash
- caching for repeated searches
- spending limits in Google Cloud
- API key restrictions
- domain restrictions where applicable
- logging and abuse detection

Google recommends secure proxy/server-side patterns when you do not want clients directly accessing web service endpoints with sensitive credentials.

## Accuracy notes

Live Places data is much better than a fixed venue list, but it still cannot guarantee:

- exact availability
- private-room availability
- updated menu prices
- reservation status
- event-specific suitability
- whether a place is too crowded that day

The app therefore provides reliability labels and warnings instead of pretending every result is guaranteed.
