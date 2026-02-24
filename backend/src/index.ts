import crypto from "crypto";
import express from "express";
import { createServer } from "http";
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import cors from "cors";
import { env } from "./env.js";

type Phase = "lobby" | "submission" | "voting" | "round_result" | "ended";

type Player = {
  id: string;
  username: string;
  score: number;
  socketId: string | null;
};

type Submission = {
  trackId: string;
  spotifyUri: string;
  title: string;
  artist: string;
  label: string;
  previewUrl: string | null;
  albumImageUrl: string | null;
};

type WinningSong = {
  playerId: string;
  username: string;
  label: string;
  spotifyUri: string;
  albumImageUrl: string | null;
};

type Party = {
  id: string;
  hostId: string;
  players: Map<string, Player>;
  phase: Phase;
  roundNumber: number;
  submissions: Map<string, Submission>;
  voteOrder: string[];
  currentSongIndex: number;
  votesBySong: Map<string, Map<string, number>>;
  timerEndsAt: number | null;
  roundWinnerId: string | null;
  roundWinnerIds: string[];
  roundWinnerSong: string | null;
  roundWinnerAverage: number | null;
  winningSongs: WinningSong[];
  finalWinningSong: WinningSong | null;
  hostTransferDueAt: number | null;
  timerHandle: NodeJS.Timeout | null;
  hostTransferHandle: NodeJS.Timeout | null;
};

type StoredParty = {
  id: string;
  hostId: string;
  phase: Phase;
  roundNumber: number;
  players: Array<{ id: string; username: string; score: number }>;
  submissions: Array<[string, Submission | string]>;
  voteOrder: string[];
  currentSongIndex: number;
  votesBySong: Array<[string, Array<[string, number]>]>;
  timerEndsAt: number | null;
  roundWinnerId: string | null;
  roundWinnerIds?: string[];
  roundWinnerSong: string | null;
  roundWinnerAverage: number | null;
  winningSongs?: WinningSong[];
  finalWinningSong?: WinningSong | null;
  hostTransferDueAt: number | null;
};

type PartyState = {
  partyId: string;
  phase: Phase;
  roundNumber: number;
  hostId: string;
  players: Array<{ id: string; username: string; score: number; connected: boolean }>;
  submissionsCount: number;
  totalPlayers: number;
  timerEndsAt: number | null;
  hostTransferDueAt: number | null;
  serverNow: number;
  viewerId: string | null;
  viewerHasSubmitted: boolean;
  currentSong:
    | {
        playerId: string;
        username: string;
        title: string;
        trackId: string;
        spotifyUri: string;
        previewUrl: string | null;
        albumImageUrl: string | null;
      }
    | null;
  canStart: boolean;
  canEndBetweenRounds: boolean;
  canVote: boolean;
  viewerHasVotedCurrentSong: boolean;
  currentSongVotesCount: number;
  currentSongEligibleVotes: number;
  roundWinner:
    | {
        playerId: string;
        username: string;
        songTitle: string;
        average: number;
      }
    | null;
  roundWinners: Array<{
    playerId: string;
    username: string;
    songTitle: string;
    average: number;
  }>;
  finalWinningSong: {
    playerId: string;
    username: string;
    songTitle: string;
    albumImageUrl: string | null;
  } | null;
  leaderboard: Array<{ id: string; username: string; score: number }>;
};

type PersistedSession = {
  token: string;
  partyId: string;
  playerId: string;
  username: string;
};

type SpotifyTrackMatch = {
  id: string;
  uri: string;
  title: string;
  artist: string;
  previewUrl: string | null;
  albumImageUrl: string | null;
};

type SpotifyTokenState = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
};

type PendingSpotifyAuthState = {
  partyId: string;
  playerId: string;
  returnTo: string;
  createdAt: number;
};

const app = express();
const server = createServer(app);

const configuredOrigins = env.CORS_ORIGINS.split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const allowAllOrigins = configuredOrigins.length === 0 || configuredOrigins.includes("*");

function isOriginAllowed(origin?: string): boolean {
  if (!origin) {
    return true;
  }

  if (allowAllOrigins) {
    return true;
  }

  return configuredOrigins.includes(origin);
}

function corsOriginHandler(
  origin: string | undefined,
  callback: (error: Error | null, allow?: boolean) => void,
): void {
  if (isOriginAllowed(origin)) {
    callback(null, true);
    return;
  }

  callback(new Error(`Origin not allowed by CORS: ${origin}`));
}

const io = new Server(server, {
  cors: {
    origin: corsOriginHandler,
    methods: ["GET", "POST"],
  },
});

const prisma = env.DATABASE_URL ? new PrismaClient() : null;
type RedisLike = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<unknown>;
  connect: () => Promise<void>;
  on: (event: string, listener: (error: unknown) => void) => void;
};
let redis: RedisLike | null = null;
let spotifyToken: SpotifyTokenState | null = null;
const spotifySessionsByPlayerId = new Map<string, SpotifyTokenState>();
const spotifySelectedDeviceByPlayerId = new Map<string, string>();
const pendingSpotifyAuthStates = new Map<string, PendingSpotifyAuthState>();

const parties = new Map<string, Party>();

app.use(
  cors({
    origin: corsOriginHandler,
  }),
);
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    persistence: {
      postgres: Boolean(prisma),
      redis: Boolean(redis),
    },
  });
});

app.get("/api/spotify/login", (req, res) => {
  const partyId = `${req.query.partyId ?? ""}`.trim();
  const playerId = `${req.query.playerId ?? ""}`.trim();
  const returnTo = `${req.query.returnTo ?? ""}`.trim();

  const party = parties.get(partyId);
  if (!party || !party.players.has(playerId)) {
    res.status(403).send("Only party members can connect Spotify.");
    return;
  }

  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_REDIRECT_URI) {
    res.status(500).send("Spotify OAuth is not configured.");
    return;
  }

  cleanupExpiredSpotifyAuthStates();
  const state = crypto.randomBytes(24).toString("hex");
  pendingSpotifyAuthStates.set(state, {
    partyId,
    playerId,
    returnTo: returnTo || `http://localhost:5173/party/${partyId}`,
    createdAt: Date.now(),
  });

  const params = new URLSearchParams({
    response_type: "code",
    client_id: env.SPOTIFY_CLIENT_ID,
    scope: "user-read-playback-state user-modify-playback-state",
    redirect_uri: env.SPOTIFY_REDIRECT_URI,
    state,
  });

  res.redirect(`https://accounts.spotify.com/authorize?${params.toString()}`);
});

app.get("/api/spotify/callback", async (req, res) => {
  const state = `${req.query.state ?? ""}`.trim();
  const code = `${req.query.code ?? ""}`.trim();
  const auth = state ? pendingSpotifyAuthStates.get(state) : undefined;
  if (!state || !auth || !code) {
    res.status(400).send("Invalid Spotify callback.");
    return;
  }
  pendingSpotifyAuthStates.delete(state);

  const credentials = Buffer.from(
    `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`,
    "utf8",
  ).toString("base64");

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: env.SPOTIFY_REDIRECT_URI,
    }),
  });

  if (!response.ok) {
    res.redirect(`${auth.returnTo}${auth.returnTo.includes("?") ? "&" : "?"}spotify=error`);
    return;
  }

  const payload = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!payload.access_token || !payload.expires_in) {
    res.redirect(`${auth.returnTo}${auth.returnTo.includes("?") ? "&" : "?"}spotify=error`);
    return;
  }

  spotifySessionsByPlayerId.set(auth.playerId, {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? null,
    expiresAt: Date.now() + payload.expires_in * 1000,
  });

  res.redirect(`${auth.returnTo}${auth.returnTo.includes("?") ? "&" : "?"}spotify=connected`);
});

app.get("/api/spotify/status", async (req, res) => {
  const partyId = `${req.query.partyId ?? ""}`.trim();
  const playerId = `${req.query.playerId ?? ""}`.trim();

  const party = parties.get(partyId);
  if (!party || !party.players.has(playerId)) {
    res.status(403).json({ message: "Only party members can view Spotify status." });
    return;
  }

  const token = await getSpotifyUserAccessToken(playerId);
  if (!token) {
    res.json({ connected: false, devices: [], selectedDeviceId: null });
    return;
  }

  const response = await spotifyUserApiRequest(playerId, "/v1/me/player/devices");
  if (!response?.ok) {
    res.json({ connected: true, devices: [], selectedDeviceId: spotifySelectedDeviceByPlayerId.get(playerId) ?? null });
    return;
  }

  const payload = (await response.json()) as {
    devices?: Array<{ id?: string; name?: string; is_active?: boolean; type?: string }>;
  };

  const devices = (payload.devices ?? [])
    .filter((device) => Boolean(device.id))
    .map((device) => ({
      id: device.id as string,
      name: device.name ?? "Unknown Device",
      isActive: Boolean(device.is_active),
      type: device.type ?? "",
    }));

  res.json({
    connected: true,
    devices,
    selectedDeviceId: spotifySelectedDeviceByPlayerId.get(playerId) ?? null,
  });
});

app.post("/api/spotify/device", (req, res) => {
  const { partyId, playerId, deviceId } = req.body as {
    partyId?: string;
    playerId?: string;
    deviceId?: string;
  };

  const party = partyId ? parties.get(partyId) : null;
  if (!party || !playerId || !party.players.has(playerId)) {
    res.status(403).json({ message: "Only party members can select Spotify device." });
    return;
  }

  if (!deviceId) {
    spotifySelectedDeviceByPlayerId.delete(playerId);
    res.json({ ok: true });
    return;
  }

  spotifySelectedDeviceByPlayerId.set(playerId, deviceId);
  res.json({ ok: true });
});

app.get("/api/spotify/search", async (req, res) => {
  const query = `${req.query.q ?? ""}`.trim();
  if (!query || query.length < 2) {
    res.json({ data: [] });
    return;
  }

  const matches = await searchSpotifyTracks(query, 8);
  res.json({ data: matches });
});

function generateId(): string {
  return `${Math.floor(100000 + Math.random() * 900000)}`;
}

function uniquePartyId(): string {
  let id = generateId();
  while (parties.has(id)) {
    id = generateId();
  }
  return id;
}

function uniquePlayerId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function generateReconnectToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

function normalizeSearch(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function getSpotifyAppAccessToken(): Promise<string | null> {
  if (spotifyToken && spotifyToken.expiresAt > Date.now() + 30_000) {
    return spotifyToken.accessToken;
  }

  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) {
    return null;
  }

  const credentials = Buffer.from(
    `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`,
    "utf8",
  ).toString("base64");

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!payload.access_token || !payload.expires_in) {
    return null;
  }

  spotifyToken = {
    accessToken: payload.access_token,
    refreshToken: null,
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
  return spotifyToken.accessToken;
}

async function refreshSpotifyUserToken(playerId: string): Promise<SpotifyTokenState | null> {
  const current = spotifySessionsByPlayerId.get(playerId);
  if (!current?.refreshToken) {
    return null;
  }

  const credentials = Buffer.from(
    `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`,
    "utf8",
  ).toString("base64");

  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(current.refreshToken)}`,
  });

  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
  };
  if (!payload.access_token || !payload.expires_in) {
    return null;
  }

  const next: SpotifyTokenState = {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? current.refreshToken,
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
  spotifySessionsByPlayerId.set(playerId, next);
  return next;
}

async function getSpotifyUserAccessToken(playerId: string): Promise<string | null> {
  const current = spotifySessionsByPlayerId.get(playerId);
  if (!current) {
    return null;
  }

  if (current.expiresAt > Date.now() + 30_000) {
    return current.accessToken;
  }

  const refreshed = await refreshSpotifyUserToken(playerId);
  return refreshed?.accessToken ?? null;
}

function cleanupExpiredSpotifyAuthStates(): void {
  const now = Date.now();
  for (const [state, value] of pendingSpotifyAuthStates.entries()) {
    if (now - value.createdAt > 10 * 60_000) {
      pendingSpotifyAuthStates.delete(state);
    }
  }
}

async function spotifyUserApiRequest(
  playerId: string,
  path: string,
  init: RequestInit = {},
): Promise<Response | null> {
  const token = await getSpotifyUserAccessToken(playerId);
  if (!token) {
    return null;
  }

  const request = () =>
    fetch(`https://api.spotify.com${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let response = await request();
  if (response.status !== 401) {
    return response;
  }

  const refreshed = await refreshSpotifyUserToken(playerId);
  if (!refreshed) {
    return response;
  }

  response = await fetch(`https://api.spotify.com${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${refreshed.accessToken}`,
    },
  });
  return response;
}

async function searchSpotifyTracks(query: string, limit = 5): Promise<SpotifyTrackMatch[]> {
  const token = await getSpotifyAppAccessToken();
  if (!token) {
    return [];
  }

  const url = new URL("/v1/search", "https://api.spotify.com");
  url.searchParams.set("q", query);
  url.searchParams.set("type", "track");
  url.searchParams.set("limit", `${limit}`);
  url.searchParams.set("market", env.SPOTIFY_MARKET);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    return [];
  }

  const payload = (await response.json()) as {
    tracks?: {
      items?: Array<{
        id?: string;
        uri?: string;
        name?: string;
        preview_url?: string | null;
        artists?: Array<{ name?: string }>;
        album?: { images?: Array<{ url?: string }> };
      }>;
    };
  };

  return (
    payload.tracks?.items
      ?.map((item) => {
        if (!item.id || !item.uri || !item.name) {
          return null;
        }

        return {
          id: item.id,
          uri: item.uri,
          title: item.name,
          artist:
            item.artists?.map((artist) => artist.name).filter((name): name is string => Boolean(name)).join(", ") ||
            "Unknown Artist",
          previewUrl: item.preview_url,
          albumImageUrl: item.album?.images?.find((image) => Boolean(image.url))?.url ?? null,
        };
      })
      .filter((item): item is SpotifyTrackMatch => item !== null) ?? []
  );
}

async function findSpotifyTrack(query: string): Promise<SpotifyTrackMatch | null> {
  const tracks = await searchSpotifyTracks(query, 5);
  if (tracks.length === 0) {
    return null;
  }

  const normalizedQuery = normalizeSearch(query);
  const exact = tracks.find((track) => normalizeSearch(track.title) === normalizedQuery);
  return exact ?? tracks[0];
}

async function getSpotifyTrackById(trackId: string): Promise<SpotifyTrackMatch | null> {
  const token = await getSpotifyAppAccessToken();
  if (!token) {
    return null;
  }

  const url = new URL(`/v1/tracks/${encodeURIComponent(trackId)}`, "https://api.spotify.com");
  url.searchParams.set("market", env.SPOTIFY_MARKET);
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    id?: string;
    uri?: string;
    name?: string;
    preview_url?: string | null;
    artists?: Array<{ name?: string }>;
    album?: { images?: Array<{ url?: string }> };
  };
  if (!payload.id || !payload.uri || !payload.name) {
    return null;
  }

  return {
    id: payload.id,
    uri: payload.uri,
    title: payload.name,
    artist:
      payload.artists?.map((artist) => artist.name).filter((name): name is string => Boolean(name)).join(", ") ||
      "Unknown Artist",
    previewUrl: payload.preview_url ?? null,
    albumImageUrl: payload.album?.images?.find((image) => Boolean(image.url))?.url ?? null,
  };
}

function sortedLeaderboard(party: Party): Array<{ id: string; username: string; score: number }> {
  return [...party.players.values()]
    .map((player) => ({ id: player.id, username: player.username, score: player.score }))
    .sort((a, b) => b.score - a.score || a.username.localeCompare(b.username));
}

function serializeParty(party: Party): StoredParty {
  return {
    id: party.id,
    hostId: party.hostId,
    phase: party.phase,
    roundNumber: party.roundNumber,
    players: [...party.players.values()].map((player) => ({
      id: player.id,
      username: player.username,
      score: player.score,
    })),
    submissions: [...party.submissions.entries()],
    voteOrder: [...party.voteOrder],
    currentSongIndex: party.currentSongIndex,
    votesBySong: [...party.votesBySong.entries()].map(
      ([songOwnerId, votes]) => [songOwnerId, [...votes.entries()]] as [string, Array<[string, number]>],
    ),
    timerEndsAt: party.timerEndsAt,
    roundWinnerId: party.roundWinnerId,
    roundWinnerIds: [...party.roundWinnerIds],
    roundWinnerSong: party.roundWinnerSong,
    roundWinnerAverage: party.roundWinnerAverage,
    winningSongs: [...party.winningSongs],
    finalWinningSong: party.finalWinningSong,
    hostTransferDueAt: party.hostTransferDueAt,
  };
}

function deserializeParty(stored: StoredParty): Party {
  const submissions = stored.submissions.map(([playerId, submission]) => {
    if (typeof submission === "string") {
      return [
        playerId,
        {
          trackId: "",
          spotifyUri: "",
          title: submission,
          artist: "",
          label: submission,
          previewUrl: null,
          albumImageUrl: null,
        } satisfies Submission,
      ] as [string, Submission];
    }

    return [
      playerId,
      {
        trackId: submission.trackId,
        spotifyUri: submission.spotifyUri ?? "",
        title: submission.title,
        artist: submission.artist,
        label: submission.label,
        previewUrl: submission.previewUrl ?? null,
        albumImageUrl: submission.albumImageUrl ?? null,
      },
    ] as [string, Submission];
  });

  return {
    id: stored.id,
    hostId: stored.hostId,
    phase: stored.phase,
    roundNumber: stored.roundNumber,
    players: new Map(
      stored.players.map((player) => [
        player.id,
        {
          ...player,
          socketId: null,
        },
      ]),
    ),
    submissions: new Map(submissions),
    voteOrder: [...stored.voteOrder],
    currentSongIndex: stored.currentSongIndex,
    votesBySong: new Map(
      stored.votesBySong.map(
        ([songOwnerId, votes]) => [songOwnerId, new Map(votes)] as [string, Map<string, number>],
      ),
    ),
    timerEndsAt: stored.timerEndsAt,
    roundWinnerId: stored.roundWinnerId,
    roundWinnerIds: [...(stored.roundWinnerIds ?? (stored.roundWinnerId ? [stored.roundWinnerId] : []))],
    roundWinnerSong: stored.roundWinnerSong,
    roundWinnerAverage: stored.roundWinnerAverage,
    winningSongs: [...(stored.winningSongs ?? [])],
    finalWinningSong: stored.finalWinningSong ?? null,
    hostTransferDueAt: stored.hostTransferDueAt,
    timerHandle: null,
    hostTransferHandle: null,
  };
}

async function persistParty(party: Party): Promise<void> {
  if (!prisma) {
    return;
  }

  const stored = serializeParty(party);

  await prisma.partyState.upsert({
    where: { id: party.id },
    create: {
      id: party.id,
      phase: party.phase,
      state: stored,
    },
    update: {
      phase: party.phase,
      state: stored,
    },
  });

  if (redis) {
    await redis.set(`party:${party.id}`, JSON.stringify(stored));
  }
}

async function loadPartiesFromPersistence(): Promise<void> {
  if (!prisma) {
    return;
  }

  const rows = await prisma.partyState.findMany();
  for (const row of rows) {
    const stored = row.state as unknown as StoredParty;
    const party = deserializeParty(stored);
    parties.set(party.id, party);

    if (redis) {
      await redis.set(`party:${party.id}`, JSON.stringify(stored));
    }
  }
}

async function persistSession(session: PersistedSession): Promise<void> {
  if (!prisma) {
    return;
  }

  await prisma.playerSession.upsert({
    where: { token: session.token },
    create: session,
    update: {
      partyId: session.partyId,
      playerId: session.playerId,
      username: session.username,
    },
  });

  if (redis) {
    await redis.set(`session:${session.token}`, JSON.stringify(session));
  }
}

async function loadSessionByToken(token: string): Promise<PersistedSession | null> {
  if (redis) {
    const value = await redis.get(`session:${token}`);
    if (value) {
      return JSON.parse(value) as PersistedSession;
    }
  }

  if (!prisma) {
    return null;
  }

  const session = await prisma.playerSession.findUnique({ where: { token } });
  if (!session) {
    return null;
  }

  const normalized: PersistedSession = {
    token: session.token,
    partyId: session.partyId,
    playerId: session.playerId,
    username: session.username,
  };

  if (redis) {
    await redis.set(`session:${token}`, JSON.stringify(normalized));
  }

  return normalized;
}

function getCurrentSong(
  party: Party,
): {
  playerId: string;
  username: string;
  title: string;
  trackId: string;
  spotifyUri: string;
  previewUrl: string | null;
  albumImageUrl: string | null;
} | null {
  const songOwnerId = party.voteOrder[party.currentSongIndex];
  if (!songOwnerId) {
    return null;
  }

  const player = party.players.get(songOwnerId);
  const submission = party.submissions.get(songOwnerId);
  if (!player || !submission) {
    return null;
  }

  return {
    playerId: player.id,
    username: player.username,
    title: submission.label,
    trackId: submission.trackId,
    spotifyUri: submission.spotifyUri,
    previewUrl: submission.previewUrl,
    albumImageUrl: submission.albumImageUrl,
  };
}

function currentSongVoteCounts(party: Party, viewerId: string | null): {
  canVote: boolean;
  viewerHasVoted: boolean;
  votesCount: number;
  eligibleVotes: number;
} {
  const currentSong = getCurrentSong(party);
  if (!currentSong) {
    return {
      canVote: false,
      viewerHasVoted: false,
      votesCount: 0,
      eligibleVotes: 0,
    };
  }

  const voteMap = party.votesBySong.get(currentSong.playerId) ?? new Map<string, number>();
  const eligibleVotes = Math.max(0, party.players.size - 1);
  const viewerHasVoted = viewerId ? voteMap.has(viewerId) : false;

  return {
    canVote:
      party.phase === "voting" &&
      !!viewerId &&
      viewerId !== currentSong.playerId &&
      !viewerHasVoted,
    viewerHasVoted,
    votesCount: voteMap.size,
    eligibleVotes,
  };
}

function partyStateForViewer(party: Party, viewerId: string | null): PartyState {
  const currentSong = getCurrentSong(party);
  const voteInfo = currentSongVoteCounts(party, viewerId);

  const winner =
    party.roundWinnerId && party.roundWinnerSong
      ? party.players.get(party.roundWinnerId)
      : null;
  const roundWinners =
    party.roundWinnerAverage !== null
      ? party.roundWinnerIds
          .map((winnerId) => {
            const winnerPlayer = party.players.get(winnerId);
            const winnerSubmission = party.submissions.get(winnerId);
            if (!winnerPlayer || !winnerSubmission) {
              return null;
            }

            return {
              playerId: winnerPlayer.id,
              username: winnerPlayer.username,
              songTitle: winnerSubmission.label,
              average: party.roundWinnerAverage,
            };
          })
          .filter(
            (
              value,
            ): value is { playerId: string; username: string; songTitle: string; average: number } =>
              value !== null,
          )
      : [];

  return {
    partyId: party.id,
    phase: party.phase,
    roundNumber: party.roundNumber,
    hostId: party.hostId,
    players: [...party.players.values()].map((player) => ({
      id: player.id,
      username: player.username,
      score: player.score,
      connected: player.socketId !== null,
    })),
    submissionsCount: party.submissions.size,
    totalPlayers: party.players.size,
    timerEndsAt: party.timerEndsAt,
    hostTransferDueAt: party.hostTransferDueAt,
    serverNow: Date.now(),
    viewerId,
    viewerHasSubmitted: viewerId ? party.submissions.has(viewerId) : false,
    currentSong,
    canStart: party.phase === "lobby" && viewerId === party.hostId && party.players.size >= 2,
    canEndBetweenRounds:
      viewerId === party.hostId &&
      (party.phase === "lobby" || party.phase === "round_result"),
    canVote: voteInfo.canVote,
    viewerHasVotedCurrentSong: voteInfo.viewerHasVoted,
    currentSongVotesCount: voteInfo.votesCount,
    currentSongEligibleVotes: voteInfo.eligibleVotes,
    roundWinner:
      winner && party.roundWinnerAverage !== null && party.roundWinnerSong !== null
        ? {
            playerId: winner.id,
            username: winner.username,
            songTitle: party.roundWinnerSong,
            average: party.roundWinnerAverage,
          }
        : null,
    roundWinners,
    finalWinningSong: party.finalWinningSong
      ? {
          playerId: party.finalWinningSong.playerId,
          username: party.finalWinningSong.username,
          songTitle: party.finalWinningSong.label,
          albumImageUrl: party.finalWinningSong.albumImageUrl,
        }
      : null,
    leaderboard: sortedLeaderboard(party),
  };
}

function emitPartyState(party: Party): void {
  for (const player of party.players.values()) {
    if (!player.socketId) {
      continue;
    }

    io.to(player.socketId).emit("party_state", partyStateForViewer(party, player.id));
  }
}

async function resolveSpotifyDeviceIdForPlayer(playerId: string): Promise<string | null> {
  const selected = spotifySelectedDeviceByPlayerId.get(playerId);
  if (selected) {
    return selected;
  }

  const response = await spotifyUserApiRequest(playerId, "/v1/me/player/devices");
  if (!response?.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    devices?: Array<{ id?: string; is_active?: boolean }>;
  };
  const active = (payload.devices ?? []).find((device) => device.id && device.is_active);
  if (!active?.id) {
    return null;
  }

  spotifySelectedDeviceByPlayerId.set(playerId, active.id);
  return active.id;
}

async function maybePlayCurrentSongOnPartySpotify(party: Party): Promise<void> {
  if (party.phase !== "voting") {
    return;
  }

  const currentSong = getCurrentSong(party);
  if (!currentSong?.spotifyUri) {
    return;
  }

  for (const player of party.players.values()) {
    if (!spotifySessionsByPlayerId.has(player.id)) {
      continue;
    }

    const deviceId = await resolveSpotifyDeviceIdForPlayer(player.id);
    if (!deviceId) {
      continue;
    }

    const response = await spotifyUserApiRequest(
      player.id,
      `/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          uris: [currentSong.spotifyUri],
        }),
      },
    );

    if (!response?.ok && player.socketId) {
      io.to(player.socketId).emit("error_message", {
        message:
          "Spotify could not start playback on your device. Open Spotify app and ensure your selected device is active.",
      });
    }
  }
}

async function maybePlaySpecificSongOnPartySpotify(party: Party, spotifyUri: string): Promise<void> {
  if (!spotifyUri) {
    return;
  }

  for (const player of party.players.values()) {
    if (!spotifySessionsByPlayerId.has(player.id)) {
      continue;
    }

    const deviceId = await resolveSpotifyDeviceIdForPlayer(player.id);
    if (!deviceId) {
      continue;
    }

    const response = await spotifyUserApiRequest(
      player.id,
      `/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          uris: [spotifyUri],
        }),
      },
    );

    if (!response?.ok && player.socketId) {
      io.to(player.socketId).emit("error_message", {
        message:
          "Spotify could not start finale playback on your device. Open Spotify app and ensure your selected device is active.",
      });
    }
  }
}

async function maybePausePartySpotify(party: Party): Promise<void> {
  for (const player of party.players.values()) {
    if (!spotifySessionsByPlayerId.has(player.id)) {
      continue;
    }

    const selectedDeviceId = spotifySelectedDeviceByPlayerId.get(player.id);
    const path = selectedDeviceId
      ? `/v1/me/player/pause?device_id=${encodeURIComponent(selectedDeviceId)}`
      : "/v1/me/player/pause";
    const response = await spotifyUserApiRequest(player.id, path, {
      method: "PUT",
    });

    if (!response || response.ok || response.status === 404) {
      continue;
    }

    if (player.socketId) {
      io.to(player.socketId).emit("error_message", {
        message: "Spotify could not pause playback automatically on your device.",
      });
    }
  }
}

function clearSubmissionTimer(party: Party): void {
  if (party.timerHandle) {
    clearTimeout(party.timerHandle);
    party.timerHandle = null;
  }
  party.timerEndsAt = null;
}

function clearHostTransferTimer(party: Party): void {
  if (party.hostTransferHandle) {
    clearTimeout(party.hostTransferHandle);
    party.hostTransferHandle = null;
  }
  party.hostTransferDueAt = null;
}

async function maybeTransferHost(party: Party): Promise<void> {
  party.hostTransferHandle = null;

  const currentHost = party.players.get(party.hostId);
  if (currentHost && currentHost.socketId) {
    clearHostTransferTimer(party);
    await persistParty(party);
    return;
  }

  const onlineCandidate = [...party.players.values()].find(
    (player) => player.id !== party.hostId && !!player.socketId,
  );
  const fallbackCandidate = [...party.players.values()].find(
    (player) => player.id !== party.hostId,
  );
  const nextHost = onlineCandidate ?? fallbackCandidate ?? null;

  clearHostTransferTimer(party);

  if (!nextHost) {
    await persistParty(party);
    return;
  }

  party.hostId = nextHost.id;
  await persistParty(party);
  emitPartyState(party);
}

function scheduleHostTransferIfNeeded(party: Party): void {
  if (party.phase === "ended") {
    return;
  }

  const host = party.players.get(party.hostId);
  if (!host || host.socketId) {
    if (party.hostTransferHandle || party.hostTransferDueAt) {
      clearHostTransferTimer(party);
      void persistParty(party);
      emitPartyState(party);
    }
    return;
  }

  if (party.hostTransferHandle) {
    return;
  }

  const dueAt = party.hostTransferDueAt ?? Date.now() + env.HOST_TRANSFER_GRACE_MS;
  party.hostTransferDueAt = dueAt;
  const delay = Math.max(0, dueAt - Date.now());

  party.hostTransferHandle = setTimeout(() => {
    void maybeTransferHost(party);
  }, delay);

  void persistParty(party);
  emitPartyState(party);
}

function finishRound(party: Party): void {
  clearSubmissionTimer(party);

  const winnerIds: string[] = [];
  let winnerAverage = -1;

  for (const playerId of party.voteOrder) {
    const votes = party.votesBySong.get(playerId);
    if (!votes || votes.size === 0) {
      continue;
    }

    const total = [...votes.values()].reduce((sum, value) => sum + value, 0);
    const average = total / votes.size;

    if (average > winnerAverage) {
      winnerAverage = average;
      winnerIds.length = 0;
      winnerIds.push(playerId);
      continue;
    }

    if (average === winnerAverage) {
      winnerIds.push(playerId);
    }
  }

  party.phase = "round_result";

  if (winnerIds.length > 0) {
    for (const winnerId of winnerIds) {
      const winner = party.players.get(winnerId);
      if (winner) {
        winner.score += 1;
        const winnerSubmission = party.submissions.get(winnerId);
        if (winnerSubmission) {
          party.winningSongs.push({
            playerId: winner.id,
            username: winner.username,
            label: winnerSubmission.label,
            spotifyUri: winnerSubmission.spotifyUri,
            albumImageUrl: winnerSubmission.albumImageUrl,
          });
        }
      }
    }

    const canonicalWinnerId = winnerIds[0] ?? null;
    party.roundWinnerId = canonicalWinnerId;
    party.roundWinnerIds = [...winnerIds];
    party.roundWinnerSong = canonicalWinnerId
      ? party.submissions.get(canonicalWinnerId)?.label ?? null
      : null;
    party.roundWinnerAverage = Number(winnerAverage.toFixed(2));
  } else {
    party.roundWinnerId = null;
    party.roundWinnerIds = [];
    party.roundWinnerSong = null;
    party.roundWinnerAverage = null;
  }

  void maybePausePartySpotify(party);
  void persistParty(party);
  emitPartyState(party);
}

function advanceVotingIfReady(party: Party): void {
  while (party.phase === "voting") {
    const currentSongOwnerId = party.voteOrder[party.currentSongIndex];

    if (!currentSongOwnerId) {
      finishRound(party);
      return;
    }

    const votes = party.votesBySong.get(currentSongOwnerId) ?? new Map<string, number>();
    const eligibleVotes = Math.max(0, party.players.size - 1);

    if (votes.size < eligibleVotes) {
      return;
    }

    party.currentSongIndex += 1;

    if (party.currentSongIndex >= party.voteOrder.length) {
      finishRound(party);
      return;
    }

    void maybePlayCurrentSongOnPartySpotify(party);
  }
}

function startVoting(party: Party): void {
  clearSubmissionTimer(party);

  party.phase = "voting";
  party.voteOrder = [...party.submissions.keys()].sort(() => Math.random() - 0.5);
  party.currentSongIndex = 0;
  party.votesBySong = new Map<string, Map<string, number>>();

  for (const playerId of party.voteOrder) {
    party.votesBySong.set(playerId, new Map<string, number>());
  }

  void maybePlayCurrentSongOnPartySpotify(party);
  advanceVotingIfReady(party);
  void persistParty(party);
  emitPartyState(party);
}

function maybeMoveFromSubmissionToVoting(party: Party): void {
  if (party.phase !== "submission") {
    return;
  }

  if (party.submissions.size >= party.players.size) {
    startVoting(party);
  }
}

function scheduleSubmissionTimer(party: Party): void {
  if (party.phase !== "submission" || !party.timerEndsAt) {
    return;
  }

  if (party.timerHandle) {
    clearTimeout(party.timerHandle);
    party.timerHandle = null;
  }

  const delay = party.timerEndsAt - Date.now();
  if (delay <= 0) {
    startVoting(party);
    return;
  }

  party.timerHandle = setTimeout(() => {
    if (party.phase === "submission") {
      startVoting(party);
    }
  }, delay);
}

function startRound(party: Party): void {
  clearSubmissionTimer(party);

  party.phase = "submission";
  party.roundNumber += 1;
  party.submissions = new Map<string, Submission>();
  party.voteOrder = [];
  party.currentSongIndex = 0;
  party.votesBySong = new Map<string, Map<string, number>>();
  party.roundWinnerId = null;
  party.roundWinnerIds = [];
  party.roundWinnerSong = null;
  party.roundWinnerAverage = null;
  party.finalWinningSong = null;

  party.timerEndsAt = Date.now() + 60_000;
  scheduleSubmissionTimer(party);

  void persistParty(party);
  emitPartyState(party);
}

function findPartyBySocketId(socketId: string): { party: Party; player: Player } | null {
  for (const party of parties.values()) {
    for (const player of party.players.values()) {
      if (player.socketId === socketId) {
        return { party, player };
      }
    }
  }

  return null;
}

function joinExistingPlayer(
  party: Party,
  playerId: string,
  socketId: string,
): { ok: true; player: Player } | { ok: false; message: string } {
  const player = party.players.get(playerId);
  if (!player) {
    return { ok: false, message: "Session not found. Please join again." };
  }

  player.socketId = socketId;

  const host = party.players.get(party.hostId);
  if (host && host.socketId) {
    clearHostTransferTimer(party);
  }

  return { ok: true, player };
}

async function resolveRejoinPlayerId(
  partyId: string,
  playerId?: string,
  reconnectToken?: string,
): Promise<{ ok: true; playerId: string } | { ok: false; message: string }> {
  if (reconnectToken) {
    const session = await loadSessionByToken(reconnectToken);
    if (!session || session.partyId !== partyId) {
      return { ok: false, message: "Reconnect token is invalid." };
    }

    if (playerId && playerId !== session.playerId) {
      return { ok: false, message: "Reconnect token does not match this player." };
    }

    return { ok: true, playerId: session.playerId };
  }

  if (playerId) {
    return { ok: true, playerId };
  }

  return { ok: false, message: "Reconnect credentials are missing." };
}

io.on("connection", (socket) => {
  socket.on("create_party", async ({ username }: { username: string }) => {
    const trimmed = username?.trim();
    if (!trimmed) {
      socket.emit("error_message", { message: "Username is required." });
      return;
    }

    const partyId = uniquePartyId();
    const playerId = uniquePlayerId();
    const reconnectToken = generateReconnectToken();

    const host: Player = {
      id: playerId,
      username: trimmed,
      score: 0,
      socketId: socket.id,
    };

    const party: Party = {
      id: partyId,
      hostId: host.id,
      players: new Map([[host.id, host]]),
      phase: "lobby",
      roundNumber: 0,
      submissions: new Map<string, Submission>(),
      voteOrder: [],
      currentSongIndex: 0,
      votesBySong: new Map<string, Map<string, number>>(),
      timerEndsAt: null,
      roundWinnerId: null,
      roundWinnerIds: [],
      roundWinnerSong: null,
      roundWinnerAverage: null,
      winningSongs: [],
      finalWinningSong: null,
      hostTransferDueAt: null,
      timerHandle: null,
      hostTransferHandle: null,
    };

    parties.set(partyId, party);
    socket.join(partyId);

    await persistParty(party);
    await persistSession({ token: reconnectToken, partyId, playerId, username: trimmed });

    socket.emit("party_created", {
      partyId,
      playerId,
      username: host.username,
      reconnectToken,
    });
    emitPartyState(party);
  });

  socket.on(
    "join_party",
    async ({ partyId, username }: { partyId: string; username: string }) => {
      const party = parties.get(partyId?.trim());
      const trimmed = username?.trim();

      if (!party) {
        socket.emit("error_message", { message: "Party not found." });
        return;
      }

      if (!trimmed) {
        socket.emit("error_message", { message: "Username is required." });
        return;
      }

      if (party.phase !== "lobby") {
        socket.emit("error_message", {
          message: "Party already started. New joins are closed.",
        });
        return;
      }

      const duplicateName = [...party.players.values()].some(
        (player) => player.username.toLowerCase() === trimmed.toLowerCase(),
      );

      if (duplicateName) {
        socket.emit("error_message", {
          message: "That username is already in use for this party.",
        });
        return;
      }

      const playerId = uniquePlayerId();
      const reconnectToken = generateReconnectToken();
      const player: Player = {
        id: playerId,
        username: trimmed,
        score: 0,
        socketId: socket.id,
      };

      party.players.set(playerId, player);
      socket.join(party.id);

      await persistParty(party);
      await persistSession({ token: reconnectToken, partyId: party.id, playerId, username: trimmed });

      socket.emit("party_joined", {
        partyId: party.id,
        playerId,
        username: player.username,
        reconnectToken,
      });
      emitPartyState(party);
    },
  );

  socket.on(
    "rejoin_party",
    async ({
      partyId,
      playerId,
      reconnectToken,
    }: {
      partyId: string;
      playerId?: string;
      reconnectToken?: string;
    }) => {
      const party = parties.get(partyId);
      if (!party) {
        socket.emit("error_message", { message: "Party no longer exists." });
        return;
      }

      const resolved = await resolveRejoinPlayerId(partyId, playerId, reconnectToken);
      if (!resolved.ok) {
        socket.emit("error_message", { message: resolved.message });
        return;
      }

      const result = joinExistingPlayer(party, resolved.playerId, socket.id);
      if (!result.ok) {
        socket.emit("error_message", { message: result.message });
        return;
      }

      socket.join(party.id);
      await persistParty(party);
      emitPartyState(party);
    },
  );

  socket.on(
    "start_party",
    ({ partyId, playerId }: { partyId: string; playerId: string }) => {
      const party = parties.get(partyId);
      if (!party || party.phase !== "lobby") {
        return;
      }

      if (party.hostId !== playerId) {
        return;
      }

      if (party.players.size < 2) {
        socket.emit("error_message", { message: "At least 2 players are required." });
        return;
      }

      startRound(party);
    },
  );

  socket.on(
    "submit_song",
    async ({
      partyId,
      playerId,
      songTitle,
      trackId,
    }: {
      partyId: string;
      playerId: string;
      songTitle: string;
      trackId?: string;
    }) => {
      const party = parties.get(partyId);
      if (!party || party.phase !== "submission") {
        return;
      }

      if (!party.players.has(playerId)) {
        return;
      }

      const trimmed = songTitle?.trim();
      if (!trimmed) {
        socket.emit("error_message", { message: "Song title is required." });
        return;
      }

      const track = trackId ? await getSpotifyTrackById(trackId) : await findSpotifyTrack(trimmed);
      if (!track) {
        socket.emit("error_message", {
          message: "Song not found in Spotify. Please submit a real track title.",
        });
        return;
      }

      const canonicalTitle = `${track.title} - ${track.artist}`;
      party.submissions.set(playerId, {
        trackId: track.id,
        spotifyUri: track.uri,
        title: track.title,
        artist: track.artist,
        label: canonicalTitle,
        previewUrl: track.previewUrl,
        albumImageUrl: track.albumImageUrl,
      });
      void persistParty(party);
      emitPartyState(party);
      maybeMoveFromSubmissionToVoting(party);
    },
  );

  socket.on(
    "submit_vote",
    ({
      partyId,
      playerId,
      value,
    }: {
      partyId: string;
      playerId: string;
      value: 1 | 2 | 3 | 4;
    }) => {
      const party = parties.get(partyId);
      if (!party || party.phase !== "voting") {
        return;
      }

      if (![1, 2, 3, 4].includes(value)) {
        return;
      }

      const currentSongOwnerId = party.voteOrder[party.currentSongIndex];
      if (!currentSongOwnerId || currentSongOwnerId === playerId) {
        return;
      }

      const voteMap = party.votesBySong.get(currentSongOwnerId);
      if (!voteMap || voteMap.has(playerId)) {
        return;
      }

      voteMap.set(playerId, value);
      void persistParty(party);
      advanceVotingIfReady(party);
      emitPartyState(party);
    },
  );

  socket.on(
    "next_round",
    ({ partyId, playerId }: { partyId: string; playerId: string }) => {
      const party = parties.get(partyId);
      if (!party || party.phase !== "round_result") {
        return;
      }

      if (party.hostId !== playerId) {
        return;
      }

      startRound(party);
    },
  );

  socket.on(
    "end_party",
    ({ partyId, playerId }: { partyId: string; playerId: string }) => {
      const party = parties.get(partyId);
      if (!party) {
        return;
      }

      if (party.hostId !== playerId) {
        return;
      }

      if (!(party.phase === "lobby" || party.phase === "round_result")) {
        socket.emit("error_message", {
          message: "You can only end the party between rounds.",
        });
        return;
      }

      clearSubmissionTimer(party);
      clearHostTransferTimer(party);
      party.phase = "ended";
      if (party.winningSongs.length > 0) {
        const randomIndex = Math.floor(Math.random() * party.winningSongs.length);
        party.finalWinningSong = party.winningSongs[randomIndex] ?? null;
      } else {
        party.finalWinningSong = null;
      }
      if (party.finalWinningSong?.spotifyUri) {
        void maybePlaySpecificSongOnPartySpotify(party, party.finalWinningSong.spotifyUri);
      } else {
        void maybePausePartySpotify(party);
      }
      void persistParty(party);
      emitPartyState(party);
    },
  );

  socket.on("disconnect", () => {
    const result = findPartyBySocketId(socket.id);
    if (!result) {
      return;
    }

    result.player.socketId = null;
    void persistParty(result.party);
    emitPartyState(result.party);

    if (result.player.id === result.party.hostId) {
      scheduleHostTransferIfNeeded(result.party);
    }
  });
});

async function restoreRuntimeState(): Promise<void> {
  await loadPartiesFromPersistence();

  for (const party of parties.values()) {
    if (party.phase === "submission") {
      scheduleSubmissionTimer(party);
    }

    if (party.phase !== "ended") {
      scheduleHostTransferIfNeeded(party);
    }
  }
}

async function bootstrap(): Promise<void> {
  if (env.REDIS_URL) {
    try {
      const dynamicImport = new Function(
        "moduleName",
        "return import(moduleName)",
      ) as (moduleName: string) => Promise<{ createClient: (input: { url: string }) => RedisLike }>;
      const redisModule = await dynamicImport("redis");
      redis = redisModule.createClient({ url: env.REDIS_URL });
      redis.on("error", (error: unknown) => {
        console.error("Redis error", error);
      });

      await redis.connect();
    } catch (error) {
      console.warn("Redis not enabled. Install `redis` in backend to activate cache mode.", error);
      redis = null;
    }
  }

  await restoreRuntimeState();

  server.listen(env.PORT, () => {
    console.log(`Server running on http://localhost:${env.PORT}`);
    console.log(`Persistence: postgres=${Boolean(prisma)} redis=${Boolean(redis)}`);
  });
}

bootstrap().catch((error) => {
  console.error("Failed to bootstrap server", error);
  process.exit(1);
});
