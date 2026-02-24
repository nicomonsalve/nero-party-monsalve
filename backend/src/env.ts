import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../.env") });

export const env = {
  PORT: process.env.PORT || 3000,
  DATABASE_URL: process.env.DATABASE_URL || "",
  REDIS_URL: process.env.REDIS_URL || "",
  CORS_ORIGINS: process.env.CORS_ORIGINS || "*",
  HOST_TRANSFER_GRACE_MS: Number(process.env.HOST_TRANSFER_GRACE_MS || 15000),
  SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID || "",
  SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET || "",
  SPOTIFY_REDIRECT_URI: process.env.SPOTIFY_REDIRECT_URI || "",
  SPOTIFY_MARKET: process.env.SPOTIFY_MARKET || "US",
};
