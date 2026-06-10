const AREA_CENTERS = {
  taipei: { label: "Taipei", lat: 25.0330, lng: 121.5654, text: "Taipei Taiwan" },
  xinyi: { label: "Xinyi / Taipei 101", lat: 25.0339, lng: 121.5645, text: "Xinyi Taipei Taiwan" },
  daan: { label: "Da’an / Zhongxiao Dunhua", lat: 25.0414, lng: 121.5516, text: "Da'an Taipei Taiwan" },
  zhongshan: { label: "Zhongshan / Taipei Main", lat: 25.0522, lng: 121.5200, text: "Zhongshan Taipei Taiwan" },
  ximen: { label: "Ximen / Wanhua", lat: 25.0421, lng: 121.5081, text: "Ximen Taipei Taiwan" },
  banqiao: { label: "Banqiao", lat: 25.0143, lng: 121.4672, text: "Banqiao New Taipei Taiwan" },
  taoyuan: { label: "Taoyuan HSR / Dayuan", lat: 25.0131, lng: 121.2146, text: "Taoyuan HSR Taiwan" }
};

const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.shortFormattedAddress",
  "places.location",
  "places.googleMapsUri",
  "places.businessStatus",
  "places.rating",
  "places.userRatingCount",
  "places.priceLevel",
  "places.websiteUri",
  "places.nationalPhoneNumber",
  "places.currentOpeningHours",
  "places.regularOpeningHours",
  "places.primaryType",
  "places.primaryTypeDisplayName",
  "places.types"
].join(",");

const limiter = new Map();

export default async function handler(req, res) {
  setSecurityHeaders(res);

  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST only" });
  }

  try {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) {
      return res.status(500).json({
        error: "Server is missing GOOGLE_MAPS_API_KEY. The app owner needs to set it once as an environment variable."
      });
    }

    const ip = getClientIp(req);
    if (!rateLimit(ip)) {
      return res.status(429).json({ error: "Too many requests. Try again shortly." });
    }

    const input = sanitizeInput(req.body || {});
    const specs = buildSearchSpecs(input);
    const maxQueries = Number(process.env.MAX_QUERIES_PER_PLAN || 7);
    const limitedSpecs = specs.slice(0, Math.max(3, Math.min(maxQueries, 9)));

    const batches = [];
    for (const spec of limitedSpecs) {
      const places = await textSearch(spec, input, apiKey);
      batches.push(...places.map((place) => normalizePlace(place, spec)));
      await sleep(80);
    }

    const unique = dedupe(batches)
      .map((place) => scorePlace(place, input))
      .sort((a, b) => b.totalScore - a.totalScore);

    const plan = buildPlan(input, unique, limitedSpecs);

    return res.status(200).json({
      ok: true,
      generatedAt: new Date().toISOString(),
      input,
      searchSpecs: limitedSpecs,
      totalUniquePlaces: unique.length,
      plan,
      allPlaces: unique.slice(0, 24)
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      error: "Plan generation failed.",
      detail: error?.message || String(error)
    });
  }
}

function setSecurityHeaders(res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function getClientIp(req) {
  return (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
}

function rateLimit(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = 20;
  const item = limiter.get(ip) || { start: now, count: 0 };
  if (now - item.start > windowMs) {
    limiter.set(ip, { start: now, count: 1 });
    return true;
  }
  item.count += 1;
  limiter.set(ip, item);
  return item.count <= max;
}

function sanitizeInput(body) {
  const allowedOccasions = ["girlfriend", "birthday", "anniversary", "apology", "justbecause"];
  const allowedAreas = Object.keys(AREA_CENTERS).concat(["custom"]);
  const allowedBudgets = ["low", "mid", "premium", "luxury"];
  const allowedPrivacy = ["private", "balanced", "public"];
  const allowedWeather = ["rain", "normal", "hot", "night"];
  const allowedVibes = ["shy", "romantic", "cute", "elegant", "artsy", "foodie", "luxury", "playful"];
  const allowedFood = ["western", "dessert", "coffee", "steak", "brunch", "drinks", "italian"];

  const areaKey = allowedAreas.includes(body.areaKey) ? body.areaKey : "taipei";
  const area = areaKey === "custom" ? AREA_CENTERS.taipei : AREA_CENTERS[areaKey];

  const customPlace = cleanText(body.customPlace || "", 80);
  const radius = clamp(Number(body.radius || 4000), 1000, 15000);

  return {
    occasion: allowedOccasions.includes(body.occasion) ? body.occasion : "girlfriend",
    areaKey,
    area,
    customPlace,
    radius,
    budget: allowedBudgets.includes(body.budget) ? body.budget : "mid",
    privacy: allowedPrivacy.includes(body.privacy) ? body.privacy : "balanced",
    weather: allowedWeather.includes(body.weather) ? body.weather : "normal",
    vibes: Array.isArray(body.vibes) ? body.vibes.filter((x) => allowedVibes.includes(x)).slice(0, 6) : ["romantic"],
    food: Array.isArray(body.food) ? body.food.filter((x) => allowedFood.includes(x)).slice(0, 5) : ["western", "dessert"],
    openNow: Boolean(body.openNow),
    includeSuppliers: body.includeSuppliers !== false,
    notes: cleanText(body.notes || "", 240)
  };
}

function cleanText(value, max) {
  return String(value).replace(/[^\p{L}\p{N}\s.,'’&()/+-]/gu, "").trim().slice(0, max);
}

function clamp(n, min, max) {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function buildSearchSpecs(input) {
  const locationText = input.areaKey === "custom" && input.customPlace
    ? `${input.customPlace}, Taiwan`
    : input.area.text;

  const specs = [];
  const add = (bucket, textQuery, includedType, priority = 1, tags = []) => {
    specs.push({
      bucket,
      textQuery: `${textQuery} near ${locationText}`,
      includedType: includedType || null,
      priority,
      tags
    });
  };

  if (input.privacy === "private" || input.vibes.includes("shy") || input.occasion === "girlfriend") {
    add("anchor", "private movie room couples", "movie_theater", 1.3, ["private", "romantic", "rain"]);
    add("anchor", "private room couple date activity", null, 1.15, ["private", "romantic"]);
    add("anchor", "KTV private room couples", "karaoke", 0.85, ["private", "playful"]);
  }

  if (input.vibes.includes("artsy") || input.budget === "low" || input.weather === "rain" || input.weather === "hot") {
    add("anchor", "art museum exhibition date", "museum", 1.05, ["artsy", "rain"]);
    add("anchor", "creative park exhibition date", "tourist_attraction", 0.95, ["artsy", "cute"]);
  }

  if (input.privacy === "public" || input.budget === "premium" || input.budget === "luxury" || input.vibes.includes("elegant") || input.vibes.includes("luxury") || input.weather === "night") {
    add("anchor", "romantic observatory night view", "tourist_attraction", 1.15, ["cinematic", "romantic"]);
    add("anchor", "romantic rooftop bar", "bar", 1.05, ["night", "premium"]);
  }

  if (input.vibes.includes("playful")) {
    add("anchor", "fun indoor couple activity", null, 1, ["playful", "rain"]);
  }

  const foodMap = {
    western: ["western restaurant", "restaurant"],
    steak: ["steakhouse", "steak_house"],
    italian: ["Italian restaurant", "italian_restaurant"],
    brunch: ["brunch cafe", "cafe"],
    coffee: ["specialty coffee cafe", "cafe"],
    dessert: ["dessert cafe", "cafe"],
    drinks: ["cocktail bar", "bar"]
  };

  const foodChoices = input.food.length ? input.food : ["western", "dessert"];
  for (const f of foodChoices) {
    const [q, type] = foodMap[f] || [`${f} restaurant`, "restaurant"];
    add("food", q, type, f === "western" ? 1.1 : 1, [f]);
  }

  const notes = input.notes.toLowerCase();
  if (notes.includes("no asian") || notes.includes("avoid asian")) {
    add("food", "American restaurant", "american_restaurant", 1.05, ["western"]);
    add("food", "European restaurant", "restaurant", 0.95, ["western"]);
  }

  if (input.includeSuppliers) {
    if (input.occasion === "birthday") {
      add("supplier", "custom birthday cake shop", "bakery", 0.95, ["cake"]);
      add("supplier", "flower shop bouquet", "florist", 0.7, ["flowers"]);
    } else {
      add("supplier", "flower shop bouquet", "florist", 0.95, ["flowers"]);
      if (input.food.includes("dessert") || notes.includes("cake")) {
        add("supplier", "custom cake dessert shop", "bakery", 0.85, ["cake"]);
      }
    }
  }

  const unique = [];
  const seen = new Set();
  for (const s of specs.sort((a, b) => b.priority - a.priority)) {
    const key = `${s.bucket}|${s.textQuery}|${s.includedType || ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(s);
    }
  }

  const anchors = unique.filter((s) => s.bucket === "anchor");
  const food = unique.filter((s) => s.bucket === "food");
  const suppliers = unique.filter((s) => s.bucket === "supplier");

  return [...anchors.slice(0, 3), ...food.slice(0, 3), ...suppliers.slice(0, 2)];
}

async function textSearch(spec, input, apiKey) {
  const body = {
    textQuery: spec.textQuery,
    languageCode: "en",
    regionCode: "TW",
    maxResultCount: 10,
    minRating: Number(process.env.MIN_RATING || 4.0),
    locationBias: {
      circle: {
        center: {
          latitude: input.area.lat,
          longitude: input.area.lng
        },
        radius: input.radius
      }
    }
  };

  if (spec.includedType) {
    body.includedType = spec.includedType;
    body.strictTypeFiltering = false;
  }

  if (input.openNow) {
    body.openNow = true;
  }

  const response = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": FIELD_MASK
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Google Places request failed (${response.status}): ${text.slice(0, 500)}`);
  }

  const data = await response.json();
  return Array.isArray(data.places) ? data.places : [];
}

function normalizePlace(p, spec) {
  const displayName = typeof p.displayName === "object" ? p.displayName.text : p.displayName;
  const typeName = typeof p.primaryTypeDisplayName === "object" ? p.primaryTypeDisplayName.text : p.primaryTypeDisplayName;

  return {
    id: p.id || `${displayName}|${p.formattedAddress}`,
    name: displayName || "Unnamed place",
    address: p.formattedAddress || p.shortFormattedAddress || "",
    shortAddress: p.shortFormattedAddress || p.formattedAddress || "",
    maps: p.googleMapsUri || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${displayName || ""} ${p.formattedAddress || ""}`)}`,
    website: p.websiteUri || "",
    phone: p.nationalPhoneNumber || "",
    businessStatus: String(p.businessStatus || ""),
    rating: Number(p.rating || 0),
    userRatingCount: Number(p.userRatingCount || 0),
    priceLevel: String(p.priceLevel || ""),
    currentOpeningHours: p.currentOpeningHours || null,
    regularOpeningHours: p.regularOpeningHours || null,
    typeName: typeName || p.primaryType || "",
    types: p.types || [],
    location: p.location || null,
    bucket: spec.bucket,
    query: spec.textQuery,
    includedType: spec.includedType,
    tags: spec.tags || []
  };
}

function dedupe(list) {
  const map = new Map();
  for (const p of list) {
    const key = p.id || `${p.name}|${p.address}`;
    if (!map.has(key)) {
      map.set(key, p);
    } else {
      const old = map.get(key);
      old.tags = [...new Set([...old.tags, ...p.tags])];
      old.query = `${old.query}; ${p.query}`;
      if (!old.bucket.includes(p.bucket)) old.bucket = `${old.bucket}+${p.bucket}`;
    }
  }

  return [...map.values()].filter((p) => !String(p.businessStatus).includes("CLOSED"));
}

function scorePlace(p, input) {
  let reliability = 0;
  let intent = 0;
  const reasons = [];
  const warnings = [];

  if (p.businessStatus.includes("OPERATIONAL")) {
    reliability += 20;
    reasons.push("operational");
  } else if (p.businessStatus) {
    warnings.push(`business status: ${p.businessStatus}`);
  }

  if (p.rating >= 4.5) { reliability += 18; reasons.push("high rating"); }
  else if (p.rating >= 4.2) { reliability += 14; reasons.push("solid rating"); }
  else if (p.rating >= 4.0) { reliability += 10; reasons.push("rating ≥ 4.0"); }
  else if (p.rating) { reliability += 4; warnings.push("rating below ideal"); }

  if (p.userRatingCount >= 1000) { reliability += 16; reasons.push("many reviews"); }
  else if (p.userRatingCount >= 300) { reliability += 12; reasons.push("review count OK"); }
  else if (p.userRatingCount >= 80) reliability += 8;
  else if (p.userRatingCount > 0) { reliability += 3; warnings.push("low review count"); }

  if (p.currentOpeningHours || p.regularOpeningHours) { reliability += 12; reasons.push("hours available"); }
  else warnings.push("hours not returned");

  if (p.website) { reliability += 10; reasons.push("website available"); }
  else warnings.push("no official website returned");

  if (p.phone) reliability += 5;
  if (p.maps) reliability += 4;

  const q = `${p.name} ${p.typeName} ${(p.types || []).join(" ")} ${(p.tags || []).join(" ")} ${p.query}`.toLowerCase();

  if (input.privacy === "private") {
    if (/private|room|ktv|karaoke|movie|cinema|包廂|包厢/.test(q)) { intent += 28; reasons.push("privacy match"); }
    else intent -= 10;
  }

  if (input.privacy === "public" && /observatory|view|rooftop|bar|lounge|tower|skyline/.test(q)) {
    intent += 24;
    reasons.push("cinematic/public match");
  }

  if (input.privacy === "balanced") intent += 8;

  if ((input.weather === "rain" || input.weather === "hot") && /museum|cinema|movie|ktv|karaoke|restaurant|cafe|bar|indoor|mall|exhibition/.test(q)) {
    intent += 22;
    reasons.push("weather-safe");
  }

  if (input.weather === "night" && /bar|lounge|observatory|steak|restaurant|night|view/.test(q)) {
    intent += 16;
    reasons.push("night fit");
  }

  if (input.vibes.includes("artsy") && /museum|gallery|exhibition|creative|art/.test(q)) { intent += 22; reasons.push("artsy fit"); }
  if ((input.vibes.includes("luxury") || input.vibes.includes("elegant")) && /steak|hotel|lounge|bar|fine|observatory|tower|premium/.test(q)) { intent += 18; reasons.push("premium/elegant fit"); }
  if (input.vibes.includes("cute") && /cafe|dessert|cake|flower|museum/.test(q)) { intent += 12; reasons.push("cute fit"); }
  if (input.vibes.includes("foodie") && /restaurant|steak|italian|cafe|dessert|bar/.test(q)) { intent += 12; reasons.push("foodie fit"); }
  if (input.vibes.includes("playful") && /ktv|karaoke|escape|game|movie|cinema/.test(q)) { intent += 14; reasons.push("playful fit"); }

  for (const f of input.food) {
    if (f === "western" && /western|american|european|italian|steak|burger|restaurant/.test(q)) intent += 9;
    if (f === "dessert" && /dessert|cake|bakery|cafe|sweet/.test(q)) intent += 10;
    if (f === "coffee" && /coffee|cafe/.test(q)) intent += 9;
    if (f === "steak" && /steak/.test(q)) intent += 14;
    if (f === "brunch" && /brunch|cafe/.test(q)) intent += 9;
    if (f === "drinks" && /bar|cocktail|beer|lounge/.test(q)) intent += 9;
    if (f === "italian" && /italian|pizza|pasta/.test(q)) intent += 12;
  }

  const price = p.priceLevel.toLowerCase();
  if (input.budget === "low" && /free|inexpensive/.test(price)) { intent += 12; reasons.push("budget fit"); }
  if (input.budget === "mid" && /inexpensive|moderate/.test(price)) { intent += 10; reasons.push("budget fit"); }
  if (input.budget === "premium" && /moderate|expensive/.test(price)) { intent += 8; reasons.push("budget fit"); }
  if (input.budget === "luxury" && /expensive|very/.test(price)) { intent += 8; reasons.push("luxury budget fit"); }

  const distanceKm = p.location ? kmDistance(input.area.lat, input.area.lng, p.location.latitude, p.location.longitude) : null;
  if (distanceKm !== null) {
    if (distanceKm <= 1.5) intent += 12;
    else if (distanceKm <= 4) intent += 8;
    else if (distanceKm <= 8) intent += 4;
    else intent -= 5;
  }

  const confidence = clamp(Math.round(reliability), 0, 100);
  const intentScore = clamp(Math.round(intent), 0, 100);
  const totalScore = clamp(Math.round(reliability * 0.48 + intent * 0.52), 0, 100);
  const confidenceLabel = confidence >= 72 ? "High" : confidence >= 52 ? "Medium" : "Needs verification";

  return {
    ...p,
    confidence,
    intentScore,
    totalScore,
    confidenceLabel,
    distanceKm,
    reasons: [...new Set(reasons)].slice(0, 8),
    warnings: [...new Set(warnings)].slice(0, 6)
  };
}

function buildPlan(input, places, specs) {
  const anchors = places.filter((p) => /anchor/.test(p.bucket) || /movie|cinema|museum|bar|observatory|tourist|ktv|karaoke|gallery|exhibition/.test(`${p.query} ${p.typeName} ${(p.types || []).join(" ")}`.toLowerCase()));
  const foods = places.filter((p) => /food/.test(p.bucket) || /restaurant|cafe|bar|bakery|steak|dessert|coffee|italian/.test(`${p.query} ${p.typeName} ${(p.types || []).join(" ")}`.toLowerCase()));
  const suppliers = places.filter((p) => /supplier/.test(p.bucket) || /florist|flower|bakery|cake/.test(`${p.query} ${p.typeName} ${(p.types || []).join(" ")}`.toLowerCase()));

  const anchor = anchors[0] || places[0] || null;
  const food = foods.find((p) => p.id !== anchor?.id) || places.find((p) => p.id !== anchor?.id) || null;
  const supplier = suppliers.find((p) => p.id !== anchor?.id && p.id !== food?.id) || null;

  return {
    concept: conceptName(input),
    anchor,
    food,
    supplier,
    script: scriptText(input),
    beforeText: beforeText(input),
    afterText: afterText(input),
    riskWarning: riskWarning(input),
    timeline: timeline(input, anchor, food, supplier),
    searchTransparency: specs.map((s) => ({
      bucket: s.bucket,
      textQuery: s.textQuery,
      includedType: s.includedType,
      mapsSearchUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.textQuery)}`
    }))
  };
}

function timeline(input, anchor, food, supplier) {
  if (!anchor) {
    return [
      { time: "Retry", title: "Widen the search", detail: "No strong live anchor was found. Try a wider radius or fewer constraints." }
    ];
  }

  if (input.privacy === "private" || input.occasion === "girlfriend") {
    return [
      { time: "T-2 days", title: "Verify and reserve", detail: `Confirm ${anchor.name} hours, reservation/private-room availability, and exact cost.${supplier ? ` Also check ${supplier.name} for flowers/cake.` : ""}` },
      { time: "Start", title: "Warm-up", detail: "Meet casually and keep the first part relaxed. Do not make the whole date feel like a performance." },
      { time: "Peak", title: `Private reveal at ${anchor.name}`, detail: "Use the quietest/private part of the venue. Give flowers or a small note first, then say the script." },
      { time: "After", title: "Food/dessert", detail: food ? `Go to ${food.name} so the night ends comfortably after the emotional moment.` : "Choose one nearby dessert/café from the live results." },
      { time: "Backup", title: "If it feels too intense", detail: "Move the question to the end of the date and keep it simple. Do not involve staff or strangers." }
    ];
  }

  if (input.budget === "premium" || input.budget === "luxury" || input.vibes.includes("elegant")) {
    return [
      { time: "T-5 days", title: "Reserve the premium anchor", detail: `Confirm ${anchor.name}${food ? ` and book ${food.name}` : ""} in advance.` },
      { time: "Before", title: "Dress-code text", detail: "Tell her to dress cute/elegant, but keep the main detail as a surprise." },
      { time: "Dinner", title: "Start with food", detail: food ? `Start at ${food.name} and keep the tone classy but relaxed.` : "Start with the best food venue from the results." },
      { time: "Peak", title: "Gift/flowers/reveal", detail: "Do the emotional moment after dinner or during a quieter transition, not while staff are hovering." },
      { time: "End", title: "Photo moment", detail: `Use ${anchor.name} as the skyline/activity ending if it matches weather and visibility.` }
    ];
  }

  return [
    { time: "T-1 day", title: "Check logistics", detail: `Verify ${anchor.name} hours and whether reservations are needed.` },
    { time: "Start", title: "Low-pressure activity", detail: `Begin at ${anchor.name} so the date feels natural before any gesture.` },
    { time: "Middle", title: "Café / food", detail: food ? `Move to ${food.name} for a warmer, more comfortable conversation.` : "Pick one of the food results nearby." },
    { time: "Peak", title: "Small gesture", detail: "Give the flowers/note near the end so it feels thoughtful rather than forced." },
    { time: "After", title: "Follow-up text", detail: "Send the after-date message later that night." }
  ];
}

function conceptName(input) {
  if (input.occasion === "girlfriend" && input.privacy === "private") return "Private, Cute, Low-Cringe Girlfriend Proposal";
  if (input.budget === "luxury" || input.vibes.includes("luxury")) return "Premium City-Night Grand Gesture";
  if (input.vibes.includes("artsy")) return "Artsy Low-Pressure Romantic Date";
  if (input.weather === "rain") return "Rain-Proof Romantic Plan";
  if (input.occasion === "birthday") return "Birthday Surprise Plan";
  return "Matched Romantic Date Plan";
}

function scriptText(input) {
  if (input.occasion === "girlfriend") return "I wanted to ask you properly because you deserve something intentional. I really like you, and being with you has become one of the best parts of my days. Would you be my girlfriend?";
  if (input.occasion === "birthday") return "I wanted today to feel like you were genuinely celebrated, not just taken somewhere. You make people’s days better, and I wanted your day to feel special too. Happy birthday.";
  if (input.occasion === "apology") return "I don’t want to overdo this or make it feel like a performance. I just wanted to show you that I care, that I listened, and that I want to do better.";
  if (input.occasion === "anniversary") return "I wanted today to feel intentional because the time we’ve shared matters to me. I’m grateful for you, for us, and for the little moments that made this feel real.";
  return "I know this is not a huge occasion, but I wanted to do something sweet because you deserve to feel appreciated.";
}

function beforeText(input) {
  if (input.privacy === "private") return "Hey, I planned something small for us. Nothing stressful — just dress cute and let me handle the rest.";
  if (input.budget === "premium" || input.budget === "luxury") return "I planned something nice for us tonight. Dress cute/elegant — I’ll handle the rest.";
  return "I planned a little date for us. It’s nothing stressful, just something I think you’ll like.";
}

function afterText(input) {
  if (input.occasion === "girlfriend") return "I’m really happy I got to ask you properly today. I hope it made you feel as special as you are to me.";
  if (input.occasion === "birthday") return "I really hope today made you feel celebrated. I’m happy I got to share it with you.";
  return "I really liked tonight. I hope it felt thoughtful and made you feel appreciated.";
}

function riskWarning(input) {
  if (input.vibes.includes("shy") || input.privacy === "private") return "Avoid public signs, staff announcements, strangers filming, or asking in the middle of a crowded restaurant.";
  if (input.budget === "luxury") return "Do not let the expensive setting replace personalization. Still add a short sincere script and one meaningful keepsake.";
  return "Keep the emotional moment short. A sincere 20-second line beats a long dramatic speech.";
}

function kmDistance(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function rad(x) { return x * Math.PI / 180; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
