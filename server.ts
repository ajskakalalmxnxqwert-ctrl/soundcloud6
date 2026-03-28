import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import axios from "axios";
import cors from "cors";

const CLIENT_IDS = [
  process.env.SOUNDCLOUD_CLIENT_ID,
  "WU4bVxk5Df0g5JC8ULzW77Ry7OM10Lyj", // User provided
  "iZIs4mchueS9S0qSH97Yp7YyvO46pZ2i", // Common public ID
  "2t9qZos706ST5v35u8A3pU9V9JS887S8",
  "a3e059563d7fd3372b49b37f00a00bcf"
].filter(Boolean) as string[];

const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY;
const RAPIDAPI_HOST = process.env.RAPIDAPI_HOST || "soundcloud-downloader-mp3.p.rapidapi.com";

async function fetchWithRetry(url: string, params: any = {}, headers: any = {}) {
  for (const clientId of CLIENT_IDS) {
    try {
      const response = await axios.get(url, {
        params: { ...params, client_id: clientId },
        headers
      });
      return { data: response.data, clientId };
    } catch (error: any) {
      if (error.response?.status === 401) {
        console.warn(`Client ID ${clientId} failed with 401, trying next...`);
        continue;
      }
      throw error;
    }
  }
  throw new Error("All SoundCloud Client IDs failed (401 Unauthorized).");
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Extremely explicit CORS handling
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }
    next();
  });
  app.use(express.json());

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", time: new Date().toISOString() });
  });

  // API Routes
  app.get("/api/resolve", async (req, res) => {
    const { url } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "SoundCloud URL is required" });
    }

    // 1. Try RapidAPI first if configured
    if (RAPIDAPI_KEY) {
      try {
        // Some RapidAPI downloaders use /download, others use /track
        // We'll try /download first as it's common
        const response = await axios.get(`https://${RAPIDAPI_HOST}/download`, {
          params: { url },
          headers: {
            'x-rapidapi-key': RAPIDAPI_KEY,
            'x-rapidapi-host': RAPIDAPI_HOST
          }
        });
        
        const data = response.data;
        if (data.link || data.url || data.download_url) {
          return res.json({
            title: data.title || "Track",
            artist: data.artist || "Unknown Artist",
            thumbnail: data.thumb || data.thumbnail || data.image || "",
            duration: data.duration || 0,
            id: Date.now(),
            download_url: data.link || data.url || data.download_url
          });
        }
      } catch (rapidError: any) {
        console.warn(`RapidAPI failed (${rapidError.response?.status || rapidError.message}), falling back to direct resolve.`);
      }
    }

    // 2. Fallback to Direct Resolve with Client ID rotation
    try {
      // Resolve the track
      const { data: track, clientId } = await fetchWithRetry(`https://api-v2.soundcloud.com/resolve`, { url });

      if (track.kind !== "track") {
        return res.status(400).json({ error: "Only single tracks are supported currently." });
      }

      // Find the best transcoding
      const transcodings = track.media?.transcodings || [];
      const bestTranscoding = transcodings.find((t: any) => t.format.protocol === "progressive") || transcodings[0];

      if (!bestTranscoding) {
        return res.status(404).json({ error: "No downloadable streams found for this track." });
      }

      // Get the stream URL using the working client ID
      const streamResponse = await axios.get(bestTranscoding.url, {
        params: { client_id: clientId }
      });
      
      res.json({
        title: track.title,
        artist: track.user.username,
        thumbnail: track.artwork_url || track.user.avatar_url,
        duration: track.duration,
        id: track.id,
        download_url: streamResponse.data.url
      });
    } catch (error: any) {
      console.error("Error resolving track:", error.response?.data || error.message);
      if (error.response?.status === 404) {
        return res.status(404).json({ error: "Track not found or is private." });
      }
      res.status(error.response?.status || 500).json({ 
        error: error.message || "Failed to fetch track info. Make sure the URL is valid and the track is public." 
      });
    }
  });

  // Proxy download to avoid CORS and provide correct filename
  app.get("/api/download-proxy", async (req, res) => {
    const { url, title } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).send("Stream URL is required");
    }

    try {
      const response = await axios({
        method: 'get',
        url: url,
        responseType: 'stream'
      });

      res.setHeader("Content-Disposition", `attachment; filename="${title || 'track'}.mp3"`);
      res.setHeader("Content-Type", "audio/mpeg");
      response.data.pipe(res);
    } catch (error: any) {
      console.error("Error proxying download:", error.message);
      res.status(500).send("Failed to download track.");
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
