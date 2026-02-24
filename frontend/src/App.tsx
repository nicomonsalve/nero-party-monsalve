import { useEffect, useMemo, useRef, useState } from "react";
import { socket } from "./lib/socket";

type Phase = "lobby" | "submission" | "voting" | "round_result" | "ended";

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
  currentSong: {
    playerId: string;
    username: string;
    title: string;
    trackId: string;
    previewUrl: string | null;
    albumImageUrl: string | null;
  } | null;
  canStart: boolean;
  canEndBetweenRounds: boolean;
  canVote: boolean;
  viewerHasVotedCurrentSong: boolean;
  currentSongVotesCount: number;
  currentSongEligibleVotes: number;
  roundWinner: {
    playerId: string;
    username: string;
    songTitle: string;
    average: number;
  } | null;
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

type Session = {
  partyId: string;
  playerId: string;
  username: string;
  reconnectToken: string;
};

type SongSuggestion = {
  id: string;
  title: string;
  artist: string;
  previewUrl: string | null;
};

type SpotifyDevice = {
  id: string;
  name: string;
  isActive: boolean;
  type: string;
};

const SESSION_STORAGE_KEY = "nero-party-session";

function parsePartyIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/party\/([A-Za-z0-9_-]+)$/);
  return match ? match[1] : null;
}

function loadSession(): Session | null {
  const raw = localStorage.getItem(SESSION_STORAGE_KEY);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Session;
    if (!parsed.partyId || !parsed.playerId || !parsed.username || !parsed.reconnectToken) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(session: Session): void {
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

function clearSession(): void {
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

function formatPhaseLabel(phase: Phase): string {
  if (phase === "round_result") {
    return "Round Result";
  }

  if (phase === "submission") {
    return "Submission";
  }

  if (phase === "voting") {
    return "Voting";
  }

  if (phase === "lobby") {
    return "Lobby";
  }

  return "Ended";
}

function medalForIndex(index: number): string {
  if (index === 0) {
    return "🥇";
  }
  if (index === 1) {
    return "🥈";
  }
  if (index === 2) {
    return "🥉";
  }
  return "";
}

function App() {
  const [routePartyId, setRoutePartyId] = useState<string | null>(() =>
    parsePartyIdFromPath(window.location.pathname),
  );
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [partyState, setPartyState] = useState<PartyState | null>(null);
  const [error, setError] = useState<string>("");

  const [createUsername, setCreateUsername] = useState("");
  const [joinPartyId, setJoinPartyId] = useState("");
  const [joinUsername, setJoinUsername] = useState("");
  const [partyJoinUsername, setPartyJoinUsername] = useState("");
  const [songTitle, setSongTitle] = useState("");
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [songSuggestions, setSongSuggestions] = useState<SongSuggestion[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [spotifyConnected, setSpotifyConnected] = useState(false);
  const [spotifyDevices, setSpotifyDevices] = useState<SpotifyDevice[]>([]);
  const [spotifySelectedDeviceId, setSpotifySelectedDeviceId] = useState<string>("");
  const [spotifyLoading, setSpotifyLoading] = useState(false);
  const [showRoundIntro, setShowRoundIntro] = useState(false);
  const [roundIntroFading, setRoundIntroFading] = useState(false);
  const [showResultPopup, setShowResultPopup] = useState(false);
  const [resultPopupFading, setResultPopupFading] = useState(false);
  const [showEndPartyPopup, setShowEndPartyPopup] = useState(false);
  const [selectedVoteValue, setSelectedVoteValue] = useState<1 | 2 | 3 | 4 | null>(null);
  const [submittingSong, setSubmittingSong] = useState(false);

  const [clockNow, setClockNow] = useState(Date.now());
  const lastIntroRoundRef = useRef(0);
  const lastResultRoundRef = useRef(0);
  const lastEndedKeyRef = useRef("");
  const backendBaseUrl =
    import.meta.env.VITE_SOCKET_URL?.trim() ||
    `${window.location.protocol}//${window.location.hostname}:3000`;

  useEffect(() => {
    const tick = setInterval(() => setClockNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRoutePartyId(parsePartyIdFromPath(window.location.pathname));
      setError("");
      setPartyState(null);
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    socket.connect();

    const onPartyCreated = (payload: Session) => {
      const nextSession = {
        partyId: payload.partyId,
        playerId: payload.playerId,
        username: payload.username,
        reconnectToken: payload.reconnectToken,
      };

      saveSession(nextSession);
      setSession(nextSession);
      navigateToParty(payload.partyId);
      setError("");
    };

    const onPartyJoined = (payload: Session) => {
      const nextSession = {
        partyId: payload.partyId,
        playerId: payload.playerId,
        username: payload.username,
        reconnectToken: payload.reconnectToken,
      };

      saveSession(nextSession);
      setSession(nextSession);
      navigateToParty(payload.partyId);
      setError("");
    };

    const onPartyState = (payload: PartyState) => {
      setPartyState(payload);
    };

    const onError = ({ message }: { message: string }) => {
      setError(message);
      setSubmittingSong(false);
    };

    socket.on("party_created", onPartyCreated);
    socket.on("party_joined", onPartyJoined);
    socket.on("party_state", onPartyState);
    socket.on("error_message", onError);

    return () => {
      socket.off("party_created", onPartyCreated);
      socket.off("party_joined", onPartyJoined);
      socket.off("party_state", onPartyState);
      socket.off("error_message", onError);
    };
  }, []);

  useEffect(() => {
    const tryRejoin = () => {
      if (!routePartyId || !session || session.partyId !== routePartyId) {
        return;
      }

      socket.emit("rejoin_party", {
        partyId: session.partyId,
        playerId: session.playerId,
        reconnectToken: session.reconnectToken,
      });
    };

    socket.on("connect", tryRejoin);
    tryRejoin();

    return () => {
      socket.off("connect", tryRejoin);
    };
  }, [routePartyId, session]);

  const secondsRemaining = useMemo(() => {
    if (!partyState?.timerEndsAt) {
      return null;
    }

    const delta = partyState.timerEndsAt - clockNow;
    return Math.max(0, Math.ceil(delta / 1000));
  }, [partyState?.timerEndsAt, clockNow]);

  const currentPlayer = useMemo(() => {
    if (!partyState || !session) {
      return null;
    }
    return partyState.players.find((player) => player.id === session.playerId) ?? null;
  }, [partyState, session]);

  const isHost = !!partyState && !!session && partyState.hostId === session.playerId;

  useEffect(() => {
    if (partyState?.phase !== "submission") {
      setSongSuggestions([]);
      setLoadingSuggestions(false);
      return;
    }

    const query = songTitle.trim();
    if (query.length < 2 || selectedTrackId) {
      setSongSuggestions([]);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoadingSuggestions(true);
      try {
        const response = await fetch(
          `${backendBaseUrl}/api/spotify/search?q=${encodeURIComponent(query)}`,
          { signal: controller.signal },
        );
        if (!response.ok) {
          setSongSuggestions([]);
          return;
        }

        const payload = (await response.json()) as { data?: SongSuggestion[] };
        setSongSuggestions(payload.data ?? []);
      } catch {
        setSongSuggestions([]);
      } finally {
        setLoadingSuggestions(false);
      }
    }, 220);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [songTitle, selectedTrackId, partyState?.phase, backendBaseUrl]);

  async function refreshSpotifyStatus(): Promise<void> {
    if (!partyState || !session) {
      return;
    }

    setSpotifyLoading(true);
    try {
      const response = await fetch(
        `${backendBaseUrl}/api/spotify/status?partyId=${encodeURIComponent(
          partyState.partyId,
        )}&playerId=${encodeURIComponent(session.playerId)}`,
      );
      if (!response.ok) {
        return;
      }
      const payload = (await response.json()) as {
        connected: boolean;
        devices: SpotifyDevice[];
        selectedDeviceId: string | null;
      };
      setSpotifyConnected(payload.connected);
      setSpotifyDevices(payload.devices ?? []);
      setSpotifySelectedDeviceId(payload.selectedDeviceId ?? "");
    } finally {
      setSpotifyLoading(false);
    }
  }

  useEffect(() => {
    if (!partyState || !session) {
      return;
    }

    void refreshSpotifyStatus();
  }, [partyState?.partyId, session?.playerId]);

  useEffect(() => {
    setSelectedVoteValue(null);
  }, [partyState?.phase, partyState?.currentSong?.playerId, partyState?.currentSong?.trackId]);

  useEffect(() => {
    if (!partyState) {
      return;
    }

    if (partyState.phase !== "submission") {
      setSubmittingSong(false);
      return;
    }

    if (partyState.viewerHasSubmitted) {
      setSubmittingSong(false);
      setSongTitle("");
      setSelectedTrackId(null);
      setSongSuggestions([]);
    }
  }, [partyState?.phase, partyState?.viewerHasSubmitted]);

  useEffect(() => {
    if (!partyState) {
      return;
    }

    if (partyState.phase !== "submission" || partyState.roundNumber <= 0) {
      return;
    }

    if (isHost && partyState.roundNumber < 2) {
      return;
    }

    if (partyState.roundNumber === lastIntroRoundRef.current) {
      return;
    }

    lastIntroRoundRef.current = partyState.roundNumber;
    setShowRoundIntro(true);
    setRoundIntroFading(false);

    const fadeTimer = setTimeout(() => {
      setRoundIntroFading(true);
    }, 2500);
    const hideTimer = setTimeout(() => {
      setShowRoundIntro(false);
    }, 3000);

    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, [partyState?.phase, partyState?.roundNumber, isHost]);

  useEffect(() => {
    if (!partyState) {
      return;
    }

    if (partyState.phase !== "round_result" || partyState.roundNumber <= 0) {
      return;
    }

    if (partyState.roundNumber === lastResultRoundRef.current) {
      return;
    }

    lastResultRoundRef.current = partyState.roundNumber;
    setShowResultPopup(true);
    setResultPopupFading(false);

    const fadeTimer = setTimeout(() => {
      setResultPopupFading(true);
    }, 2600);
    const hideTimer = setTimeout(() => {
      setShowResultPopup(false);
    }, 3200);

    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, [partyState?.phase, partyState?.roundNumber, partyState?.partyId]);

  useEffect(() => {
    if (!partyState) {
      return;
    }

    if (partyState.phase !== "ended") {
      return;
    }

    const endedKey = `${partyState.partyId}:${partyState.roundNumber}`;
    if (endedKey === lastEndedKeyRef.current) {
      return;
    }

    lastEndedKeyRef.current = endedKey;
    setShowEndPartyPopup(true);
  }, [partyState?.phase, partyState?.roundNumber]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const spotifyResult = params.get("spotify");
    if (!spotifyResult) {
      return;
    }

    if (spotifyResult === "connected") {
      setError("");
      void refreshSpotifyStatus();
    }
    if (spotifyResult === "error") {
      setError("Spotify login failed. Please try again.");
    }

    params.delete("spotify");
    const query = params.toString();
    const next = `${window.location.pathname}${query ? `?${query}` : ""}`;
    window.history.replaceState({}, "", next);
  }, [partyState?.partyId, session?.playerId]);

  function connectSpotify(): void {
    if (!partyState || !session) {
      return;
    }

    const returnTo = `${window.location.origin}/party/${partyState.partyId}`;
    const loginUrl = `${backendBaseUrl}/api/spotify/login?partyId=${encodeURIComponent(
      partyState.partyId,
    )}&playerId=${encodeURIComponent(session.playerId)}&returnTo=${encodeURIComponent(returnTo)}`;
    window.location.href = loginUrl;
  }

  async function saveSpotifyDevice(deviceId: string): Promise<void> {
    if (!partyState || !session) {
      return;
    }

    setSpotifySelectedDeviceId(deviceId);
    await fetch(`${backendBaseUrl}/api/spotify/device`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        partyId: partyState.partyId,
        playerId: session.playerId,
        deviceId,
      }),
    });
  }

  function navigateTo(path: string): void {
    window.history.pushState({}, "", path);
    setRoutePartyId(parsePartyIdFromPath(path));
  }

  function navigateToParty(partyId: string): void {
    navigateTo(`/party/${partyId}`);
  }

  function backToHome(): void {
    setPartyState(null);
    setShowEndPartyPopup(false);
    setError("");
    navigateTo("/");
  }

  function handleCreateParty(): void {
    const username = createUsername.trim();
    if (!username) {
      setError("Enter a username to create a party.");
      return;
    }

    socket.emit("create_party", { username });
  }

  function handleJoinFromLanding(): void {
    const partyId = joinPartyId.trim();
    const username = joinUsername.trim();

    if (!partyId || !username) {
      setError("Enter both party ID and username.");
      return;
    }

    socket.emit("join_party", { partyId, username });
  }

  function handleJoinFromPartyPage(): void {
    if (!routePartyId) {
      return;
    }

    const username = partyJoinUsername.trim();
    if (!username) {
      setError("Enter a username to join this party.");
      return;
    }

    socket.emit("join_party", { partyId: routePartyId, username });
  }

  function submitSong(): void {
    if (!partyState || !session) {
      return;
    }

    const title = songTitle.trim();
    if (!title) {
      setError("Enter a song title before submitting.");
      return;
    }

    if (submittingSong) {
      return;
    }

    setSubmittingSong(true);
    socket.emit("submit_song", {
      partyId: partyState.partyId,
      playerId: session.playerId,
      songTitle: title,
      trackId: selectedTrackId ?? undefined,
    });
  }

  function submitVote(value: 1 | 2 | 3 | 4): void {
    if (!partyState || !session) {
      return;
    }

    setSelectedVoteValue(value);
    socket.emit("submit_vote", {
      partyId: partyState.partyId,
      playerId: session.playerId,
      value,
    });
  }

  function startParty(): void {
    if (!partyState || !session) {
      return;
    }

    socket.emit("start_party", {
      partyId: partyState.partyId,
      playerId: session.playerId,
    });
  }

  function nextRound(): void {
    if (!partyState || !session) {
      return;
    }

    socket.emit("next_round", {
      partyId: partyState.partyId,
      playerId: session.playerId,
    });
  }

  function endParty(): void {
    if (!partyState || !session) {
      return;
    }

    socket.emit("end_party", {
      partyId: partyState.partyId,
      playerId: session.playerId,
    });
  }

  function leaveSession(): void {
    clearSession();
    setSession(null);
    setPartyState(null);
    setError("");
    backToHome();
  }

  const onPartyRouteWithoutSession =
    !!routePartyId && (!session || session.partyId !== routePartyId);
  const playerById = useMemo(
    () => new Map((partyState?.players ?? []).map((player) => [player.id, player])),
    [partyState?.players],
  );
  const podiumFirst = partyState?.leaderboard[0] ?? null;
  const podiumSecond = partyState?.leaderboard[1] ?? null;
  const podiumThird = partyState?.leaderboard[2] ?? null;
  const podiumRest = partyState?.leaderboard.slice(3) ?? [];
  const roundWinners = partyState?.roundWinners ?? [];
  const showSubmissionOverlay = !!partyState && partyState.phase === "submission" && !partyState.viewerHasSubmitted;
  const showVotingOverlay = !!partyState && partyState.phase === "voting";

  return (
    <div className="min-h-screen text-zinc-50">
      {showRoundIntro && partyState ? (
        <div
          className={`fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/95 px-4 transition-opacity duration-500 ${
            roundIntroFading ? "opacity-0" : "opacity-100"
          }`}
        >
          <div className="neo-panel w-full max-w-2xl p-8 text-center">
            <h2 className="text-5xl font-semibold">Round {partyState.roundNumber}</h2>
            <p className="mt-4 text-sm text-zinc-400">Current leaderboard</p>
            <ol className="mt-4 space-y-2 text-left text-lg">
              {partyState.leaderboard.map((entry, index) => (
                <li key={entry.id} className="flex items-center justify-between">
                  <span>
                    {medalForIndex(index)} {entry.username}
                  </span>
                  <span className="text-zinc-300">{entry.score} pts</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      ) : null}
      {showResultPopup && partyState ? (
        <div
          className={`fixed inset-0 z-[60] flex items-center justify-center overflow-hidden bg-zinc-950/95 px-4 transition-opacity duration-500 ${
            resultPopupFading ? "opacity-0" : "opacity-100"
          }`}
        >
          <div className="pointer-events-none absolute inset-0">
            {Array.from({ length: 42 }).map((_, index) => (
              <span
                key={index}
                className="absolute rounded-full opacity-80"
                style={{
                  left: `${(index * 37) % 100}%`,
                  top: `${(index * 19) % 100}%`,
                  width: `${6 + (index % 6)}px`,
                  height: `${6 + (index % 6)}px`,
                  backgroundColor: index % 3 === 0 ? "#22c55e" : index % 3 === 1 ? "#a1a1aa" : "#fafafa",
                }}
              />
            ))}
          </div>
          <div className="neo-panel relative w-full max-w-3xl p-8 text-center">
            <p className="text-xs uppercase tracking-[0.2em] text-zinc-400">Round {partyState.roundNumber}</p>
            <h2 className="mt-3 text-4xl font-semibold">Round Result</h2>
            {roundWinners.length > 1 ? (
              <>
                <p className="mt-4 text-lg text-zinc-200">Tie winner: everyone below gets 1 point</p>
                <ul className="mt-4 space-y-2 text-left text-base">
                  {roundWinners.map((winner) => (
                    <li key={winner.playerId} className="flex items-center justify-between gap-3">
                      <span className="font-medium text-zinc-100">{winner.username}</span>
                      <span className="text-zinc-300">
                        "{winner.songTitle}" ({winner.average.toFixed(2)})
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : partyState.roundWinner ? (
              <p className="mt-4 text-lg text-zinc-200">
                Winner: <span className="font-semibold text-zinc-50">{partyState.roundWinner.username}</span> with "
                {partyState.roundWinner.songTitle}" ({partyState.roundWinner.average.toFixed(2)})
              </p>
            ) : (
              <p className="mt-4 text-lg text-zinc-300">No winner this round.</p>
            )}
          </div>
        </div>
      ) : null}
      {showSubmissionOverlay && partyState ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-zinc-950 px-4">
          <div className="neo-panel w-full max-w-3xl p-8 text-center">
            <p className="text-xs uppercase tracking-[0.2em] text-zinc-400">Round {partyState.roundNumber}</p>
            <h2 className="mt-3 text-4xl font-semibold sm:text-5xl">Submit Your Song</h2>
            <p className="mt-3 text-sm text-zinc-400">
              {partyState.submissionsCount}/{partyState.totalPlayers} submitted
            </p>
            {secondsRemaining !== null ? (
              <p className="mt-4 text-6xl font-semibold text-lime-300 sm:text-7xl">{secondsRemaining}s</p>
            ) : null}
            <div className="mx-auto mt-8 flex max-w-2xl flex-col gap-3 sm:flex-row">
              <div className="relative w-full">
                <input
                  className="neo-input"
                  placeholder="Song title"
                  value={songTitle}
                  onChange={(event) => {
                    setSongTitle(event.target.value);
                    setSelectedTrackId(null);
                  }}
                />
                {songSuggestions.length > 0 ? (
                  <div className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 text-left">
                    {songSuggestions.map((suggestion) => (
                      <button
                        key={suggestion.id}
                        className="block w-full border-b border-zinc-800 px-3 py-2 text-left text-sm hover:bg-zinc-800"
                        onClick={() => {
                          setSongTitle(`${suggestion.title} - ${suggestion.artist}`);
                          setSelectedTrackId(suggestion.id);
                          setSongSuggestions([]);
                        }}
                        type="button"
                      >
                        {suggestion.title} - {suggestion.artist}
                      </button>
                    ))}
                  </div>
                ) : null}
                {loadingSuggestions ? (
                  <p className="mt-1 text-left text-xs text-zinc-500">Searching tracks...</p>
                ) : null}
              </div>
              <button
                className="neo-btn touch-manipulation px-8 text-lg disabled:opacity-50"
                onClick={submitSong}
                disabled={submittingSong}
              >
                {submittingSong ? "Submitting..." : "Submit"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {showVotingOverlay && partyState ? (
        <div className="fixed inset-0 z-40 overflow-y-auto bg-zinc-950 px-4 py-8">
          <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col items-center justify-center text-center">
            <p className="text-xs uppercase tracking-[0.2em] text-zinc-400">Round {partyState.roundNumber}</p>
            <h2 className="mt-2 text-4xl font-semibold sm:text-5xl">Vote This Song</h2>
            {partyState.currentSong ? (
              <>
                <p className="mt-4 text-xl text-zinc-100 sm:text-2xl">{partyState.currentSong.title}</p>
                <p className="mt-1 text-sm text-zinc-400">Submitted by {partyState.currentSong.username}</p>
                {partyState.currentSong.albumImageUrl ? (
                  <img
                    src={partyState.currentSong.albumImageUrl}
                    alt={`${partyState.currentSong.title} album cover`}
                    className="mt-6 h-64 w-64 rounded-xl border border-zinc-700 object-cover shadow-xl shadow-black/40 sm:h-80 sm:w-80"
                  />
                ) : (
                  <div className="mt-6 flex h-64 w-64 items-center justify-center rounded-xl border border-zinc-700 bg-zinc-900 text-6xl sm:h-80 sm:w-80">
                    🎵
                  </div>
                )}
                <p className="mt-6 text-sm text-zinc-400">
                  Votes: {partyState.currentSongVotesCount}/{partyState.currentSongEligibleVotes}
                </p>
                {partyState.canVote ? (
                  <div className="mt-6 flex flex-nowrap justify-center gap-2 sm:gap-4">
                    {[
                      { value: 1 as const, label: "❌" },
                      { value: 2 as const, label: "🙈" },
                      { value: 3 as const, label: "🧊" },
                      { value: 4 as const, label: "🔥" },
                    ].map((option) => (
                      <button
                        key={option.value}
                        className={`neo-btn-secondary min-h-16 min-w-16 px-3 text-3xl leading-none transition-transform duration-150 sm:min-h-24 sm:min-w-24 sm:px-6 sm:text-5xl ${
                          selectedVoteValue === option.value ? "scale-110" : "scale-100"
                        }`}
                        onClick={() => submitVote(option.value)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="mt-6 text-lg text-zinc-300">
                    {partyState.viewerHasVotedCurrentSong
                      ? "You already voted for this song."
                      : "You can't vote on your own song."}
                  </p>
                )}
              </>
            ) : (
              <p className="mt-4 text-sm text-zinc-400">Preparing songs...</p>
            )}
          </div>
        </div>
      ) : null}
      {showEndPartyPopup && partyState?.phase === "ended" ? (
        <div className="fixed inset-0 z-[70] overflow-y-auto bg-zinc-950/95 px-4 py-8">
          <div className="mx-auto w-full max-w-5xl">
            <div className="neo-panel p-6 sm:p-8">
              <p className="text-xs uppercase tracking-[0.2em] text-zinc-400">Session Ended</p>
              <h2 className="mt-2 text-3xl font-semibold sm:text-4xl">Final Podium</h2>
              {partyState.finalWinningSong ? (
                <div className="mt-6 grid gap-6 md:grid-cols-[320px_minmax(0,1fr)] md:items-center">
                  <div className="mx-auto w-full max-w-xs">
                    {partyState.finalWinningSong.albumImageUrl ? (
                      <img
                        src={partyState.finalWinningSong.albumImageUrl}
                        alt={`${partyState.finalWinningSong.songTitle} album cover`}
                        className="h-72 w-full rounded-xl border border-zinc-700 object-cover shadow-xl shadow-black/40"
                      />
                    ) : (
                      <div className="flex h-72 w-full items-center justify-center rounded-xl border border-zinc-700 bg-zinc-900 text-6xl">
                        🎵
                      </div>
                    )}
                    <p className="mt-3 text-sm text-zinc-300">Now playing random winning song</p>
                    <p className="text-sm text-zinc-100">{partyState.finalWinningSong.songTitle}</p>
                    <p className="text-xs text-zinc-400">by {partyState.finalWinningSong.username}</p>
                  </div>
                  <div>
                    <div className="mt-2 flex items-end justify-center gap-4">
                      <div className="flex w-1/3 flex-col items-center">
                        {podiumSecond ? (
                          <>
                            <p className="text-xs text-zinc-400">2nd</p>
                            <p className="text-sm font-medium">{podiumSecond.username}</p>
                            <div className="mt-2 flex h-24 w-full items-center justify-center rounded-t-md border border-zinc-700 bg-zinc-800/70">
                              <span className="text-3xl">🥈</span>
                            </div>
                            <p className="mt-2 text-sm text-zinc-300">{podiumSecond.score} pts</p>
                          </>
                        ) : (
                          <div className="h-24 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                        )}
                      </div>
                      <div className="flex w-1/3 flex-col items-center">
                        {podiumFirst ? (
                          <>
                            <p className="text-xs text-zinc-300">1st</p>
                            <p className="text-sm font-semibold">{podiumFirst.username}</p>
                            <div className="mt-2 flex h-32 w-full items-center justify-center rounded-t-md border border-yellow-500/50 bg-yellow-950/40">
                              <span className="text-4xl">🥇</span>
                            </div>
                            <p className="mt-2 text-sm text-yellow-200">{podiumFirst.score} pts</p>
                          </>
                        ) : (
                          <div className="h-32 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                        )}
                      </div>
                      <div className="flex w-1/3 flex-col items-center">
                        {podiumThird ? (
                          <>
                            <p className="text-xs text-zinc-400">3rd</p>
                            <p className="text-sm font-medium">{podiumThird.username}</p>
                            <div className="mt-2 flex h-20 w-full items-center justify-center rounded-t-md border border-zinc-700 bg-zinc-800/70">
                              <span className="text-3xl">🥉</span>
                            </div>
                            <p className="mt-2 text-sm text-zinc-300">{podiumThird.score} pts</p>
                          </>
                        ) : (
                          <div className="h-20 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <p className="mt-4 text-sm text-zinc-400">No winning song history was available to play.</p>
              )}
              <button className="neo-btn-secondary mt-8" onClick={leaveSession}>
                Back to landing page
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <main className="mx-auto max-w-5xl px-4 py-8">
        <header className="neo-panel mb-8 p-6">
          <h1 className="text-4xl font-semibold tracking-tight">Nero Party</h1>
          <p className="mt-2 text-sm text-zinc-300">
            Real-time song battle with timed rounds and live scoring.
          </p>
        </header>

        {error ? (
          <div className="mb-6 rounded-lg border border-rose-700/60 bg-rose-950/70 px-4 py-3 text-sm text-rose-200">
            {error}
          </div>
        ) : null}

        {!routePartyId ? (
          <section className="grid gap-6 md:grid-cols-2">
            <div className="neo-panel p-6">
              <h2 className="text-xl font-semibold">1. Create a party</h2>
              <p className="mt-2 text-sm text-zinc-300">You become the host and control rounds.</p>
              <input
                className="neo-input mt-4"
                placeholder="Your username"
                value={createUsername}
                onChange={(event) => setCreateUsername(event.target.value)}
              />
              <button
                className="neo-btn mt-4 w-full"
                onClick={handleCreateParty}
              >
                Create party
              </button>
            </div>

            <div className="neo-panel p-6">
              <h2 className="text-xl font-semibold">2. Join a party</h2>
              <p className="mt-2 text-sm text-zinc-300">Enter the party ID and your username.</p>
              <input
                className="neo-input mt-4"
                placeholder="Party ID"
                value={joinPartyId}
                onChange={(event) => setJoinPartyId(event.target.value)}
              />
              <input
                className="neo-input mt-3"
                placeholder="Your username"
                value={joinUsername}
                onChange={(event) => setJoinUsername(event.target.value)}
              />
              <button
                className="neo-btn mt-4 w-full"
                onClick={handleJoinFromLanding}
              >
                Join party
              </button>
            </div>
          </section>
        ) : null}

        {onPartyRouteWithoutSession ? (
          <section className="neo-panel p-6">
            <h2 className="text-xl font-semibold">Join party {routePartyId}</h2>
            <p className="mt-2 text-sm text-zinc-300">
              Choose a username for this session.
            </p>
            <div className="mt-4 flex flex-col gap-3 sm:flex-row">
              <input
                className="neo-input"
                placeholder="Username"
                value={partyJoinUsername}
                onChange={(event) => setPartyJoinUsername(event.target.value)}
              />
              <button
                className="neo-btn"
                onClick={handleJoinFromPartyPage}
              >
                Join
              </button>
            </div>
            <button className="mt-4 text-sm text-zinc-400 hover:text-zinc-200" onClick={backToHome}>
              Back
            </button>
          </section>
        ) : null}

        {routePartyId && session && session.partyId === routePartyId ? (
          <section className="space-y-6">
            <div className="neo-panel p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-xs uppercase tracking-wide text-zinc-500">Party ID</p>
                  <p className="text-2xl font-semibold">{routePartyId}</p>
                </div>
                <div className="flex items-center gap-2">
                  {partyState?.phase === "ended" ? null : (
                    <button
                      className="neo-btn-secondary px-3 py-2 text-xs"
                      onClick={leaveSession}
                    >
                      Leave
                    </button>
                  )}
                </div>
              </div>

              {partyState ? (
                <>
                  <div className="mt-6 grid gap-6">
                    {partyState.phase === "round_result" ? (
                      <div className="neo-panel p-4">
                        <h3 className="text-lg font-semibold">Round {partyState.roundNumber} result</h3>
                        {roundWinners.length > 1 ? (
                          <div className="mt-2">
                            <p className="text-sm text-zinc-300">
                              Tie: each top player gets 1 point ({roundWinners[0]?.average.toFixed(2)} avg)
                            </p>
                            <ul className="mt-2 space-y-1 text-sm text-zinc-300">
                              {roundWinners.map((winner) => (
                                <li key={winner.playerId}>
                                  <span className="font-semibold">{winner.username}</span> with "{winner.songTitle}"
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : partyState.roundWinner ? (
                          <p className="mt-2 text-sm text-zinc-300">
                            Winner: <span className="font-semibold">{partyState.roundWinner.username}</span> with "
                            {partyState.roundWinner.songTitle}" ({partyState.roundWinner.average.toFixed(2)} avg)
                          </p>
                        ) : (
                          <p className="mt-2 text-sm text-zinc-400">No winner this round.</p>
                        )}

                        {isHost ? (
                          <div className="mt-4 flex flex-wrap gap-3">
                            <button
                              className="neo-btn"
                              onClick={nextRound}
                            >
                              Start next round
                            </button>
                            <button
                              className="neo-btn-secondary border-rose-600 text-rose-300 hover:bg-rose-950/60"
                              onClick={endParty}
                            >
                              End session
                            </button>
                          </div>
                        ) : (
                          <p className="mt-2 text-sm text-zinc-400">Waiting for host action.</p>
                        )}
                      </div>
                    ) : (
                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="neo-panel p-4">
                          <p className="text-xs uppercase tracking-wide text-zinc-500">You are</p>
                          <p className="text-base font-medium">
                            {currentPlayer?.username ?? session.username}
                            {isHost ? " (Host)" : ""}
                          </p>
                          <p className="mt-1 text-xs text-zinc-400">Round {partyState.roundNumber || 0}</p>
                          <p className="mt-1 text-xs text-zinc-300">Phase: {formatPhaseLabel(partyState.phase)}</p>
                          {secondsRemaining !== null ? (
                            <p className="mt-2 text-base font-semibold text-lime-300">{secondsRemaining}s</p>
                          ) : null}
                          {partyState.hostTransferDueAt && !isHost ? (
                            <p className="mt-2 text-xs text-amber-200">
                              Host reconnect window ends in{" "}
                              {Math.max(0, Math.ceil((partyState.hostTransferDueAt - Date.now()) / 1000))}s
                            </p>
                          ) : null}
                        </div>

                        <div className="neo-panel p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold">Spotify Connect</h3>
                            <button className="neo-btn-secondary px-2 py-1 text-xs" onClick={() => void refreshSpotifyStatus()}>
                              Refresh
                            </button>
                          </div>
                          {!spotifyConnected ? (
                            <div className="mt-3 space-y-3">
                              <p className="text-xs text-zinc-400">
                                Connect Spotify to play voting songs on your device.
                              </p>
                              <button className="neo-btn w-full" onClick={connectSpotify}>
                                Connect Spotify
                              </button>
                            </div>
                        ) : (
                          <div className="mt-3 space-y-3">
                            <p className="text-xs text-emerald-300">Spotify connected.</p>
                            <div className="flex flex-wrap gap-2">
                              <button className="neo-btn-secondary px-3 py-1.5 text-xs" onClick={connectSpotify}>
                                Reconnect Spotify
                              </button>
                            </div>
                            <select
                              className="neo-input"
                              value={spotifySelectedDeviceId}
                              onChange={(event) => void saveSpotifyDevice(event.target.value)}
                            >
                              <option value="">Select Spotify device</option>
                              {spotifyDevices.map((device) => (
                                <option key={device.id} value={device.id}>
                                  {device.name} {device.isActive ? "(Active)" : ""}
                                </option>
                              ))}
                            </select>
                            {spotifyDevices.length === 0 ? (
                              <p className="text-xs text-amber-200">
                                No Spotify devices found yet. Open Spotify on your phone/computer, then Refresh.
                              </p>
                            ) : null}
                            {spotifyLoading ? (
                              <span className="text-xs text-zinc-500">Loading devices...</span>
                            ) : null}
                            <p className="text-xs text-zinc-500">Keep Spotify open on this device.</p>
                          </div>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="neo-panel p-6 lg:p-8">
                      <p className="text-xs uppercase tracking-wide text-zinc-500">Players</p>
                      <div className="mt-5 flex items-end justify-center gap-4">
                        <div className="flex w-1/3 flex-col items-center">
                          {podiumSecond ? (
                            <>
                              <p className="text-xs text-zinc-400">2nd</p>
                              <p className="text-sm font-medium">
                                {podiumSecond.username}
                                {podiumSecond.id === partyState.hostId ? " (Host)" : ""}
                              </p>
                              <div className="mt-2 flex h-24 w-full items-center justify-center rounded-t-md border border-zinc-700 bg-zinc-800/70">
                                <span className="text-3xl">🥈</span>
                              </div>
                              <p className="mt-2 text-sm text-zinc-300">{podiumSecond.score} pts</p>
                            </>
                          ) : (
                            <div className="h-24 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                          )}
                        </div>

                        <div className="flex w-1/3 flex-col items-center">
                          {podiumFirst ? (
                            <>
                              <p className="text-xs text-zinc-300">1st</p>
                              <p className="text-sm font-semibold">
                                {podiumFirst.username}
                                {podiumFirst.id === partyState.hostId ? " (Host)" : ""}
                              </p>
                              <div className="mt-2 flex h-32 w-full items-center justify-center rounded-t-md border border-yellow-500/50 bg-yellow-950/40">
                                <span className="text-4xl">🥇</span>
                              </div>
                              <p className="mt-2 text-sm text-yellow-200">{podiumFirst.score} pts</p>
                            </>
                          ) : (
                            <div className="h-32 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                          )}
                        </div>

                        <div className="flex w-1/3 flex-col items-center">
                          {podiumThird ? (
                            <>
                              <p className="text-xs text-zinc-400">3rd</p>
                              <p className="text-sm font-medium">
                                {podiumThird.username}
                                {podiumThird.id === partyState.hostId ? " (Host)" : ""}
                              </p>
                              <div className="mt-2 flex h-20 w-full items-center justify-center rounded-t-md border border-zinc-700 bg-zinc-800/70">
                                <span className="text-3xl">🥉</span>
                              </div>
                              <p className="mt-2 text-sm text-zinc-300">{podiumThird.score} pts</p>
                            </>
                          ) : (
                            <div className="h-20 w-full rounded-t-md border border-zinc-800 bg-zinc-900/30" />
                          )}
                        </div>
                      </div>
                      {podiumRest.length > 0 ? (
                        <ul className="mt-4 space-y-1 text-sm text-zinc-400">
                          {podiumRest.map((entry, index) => {
                            const player = playerById.get(entry.id);
                            return (
                              <li key={entry.id} className="flex items-center justify-between">
                                <span>
                                  #{index + 4} {entry.username}
                                  {entry.id === partyState.hostId ? " (Host)" : ""}
                                </span>
                                <span>{player?.score ?? entry.score} pts</span>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </div>
                  </div>

                  {partyState.phase === "lobby" ? (
                    <div className="neo-panel mt-6 p-6">
                      <p className="text-sm text-zinc-300">
                        Waiting room: {partyState.totalPlayers} player(s) joined.
                      </p>
                      {isHost ? (
                        <div className="mt-4 flex flex-wrap gap-3">
                          <button
                            className="neo-btn disabled:opacity-40"
                            disabled={!partyState.canStart}
                            onClick={startParty}
                          >
                            Start party
                          </button>
                          <button
                            className="neo-btn-secondary border-rose-600 text-rose-300 hover:bg-rose-950/60"
                            onClick={endParty}
                          >
                            End session
                          </button>
                        </div>
                      ) : (
                        <p className="mt-2 text-sm text-zinc-400">Host will start when ready.</p>
                      )}
                    </div>
                  ) : null}

                  {partyState.phase === "submission" ? (
                    <div className="neo-panel mt-6 p-6">
                      <h3 className="text-lg font-semibold">Round {partyState.roundNumber}</h3>
                      <p className="mt-2 text-sm text-zinc-400">
                        Submit one song within 1 minute. ({partyState.submissionsCount}/
                        {partyState.totalPlayers} submitted)
                      </p>
                      {!partyState.viewerHasSubmitted ? (
                        <p className="mt-4 text-sm text-zinc-300">
                          Submission popup is open. Choose a song there.
                        </p>
                      ) : (
                        <p className="mt-4 text-sm text-emerald-300">
                          Your song was submitted. Waiting for everyone else.
                        </p>
                      )}
                    </div>
                  ) : null}

                  {partyState.phase === "voting" ? (
                    <div className="neo-panel mt-6 p-4">
                      <h3 className="text-lg font-semibold">Voting</h3>
                      <p className="mt-2 text-sm text-zinc-300">
                        Voting is in fullscreen mode.
                      </p>
                    </div>
                  ) : null}

                  {partyState.phase === "round_result" ? (
                    <div className="neo-panel mt-6 p-4">
                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="neo-panel p-4">
                          <p className="text-xs uppercase tracking-wide text-zinc-500">You are</p>
                          <p className="text-base font-medium">
                            {currentPlayer?.username ?? session.username}
                            {isHost ? " (Host)" : ""}
                          </p>
                          <p className="mt-1 text-xs text-zinc-400">Round {partyState.roundNumber || 0}</p>
                          <p className="mt-1 text-xs text-zinc-300">Phase: {formatPhaseLabel(partyState.phase)}</p>
                          {secondsRemaining !== null ? (
                            <p className="mt-2 text-base font-semibold text-lime-300">{secondsRemaining}s</p>
                          ) : null}
                          {partyState.hostTransferDueAt && !isHost ? (
                            <p className="mt-2 text-xs text-amber-200">
                              Host reconnect window ends in{" "}
                              {Math.max(0, Math.ceil((partyState.hostTransferDueAt - Date.now()) / 1000))}s
                            </p>
                          ) : null}
                        </div>

                        <div className="neo-panel p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold">Spotify Connect</h3>
                            <button className="neo-btn-secondary px-2 py-1 text-xs" onClick={() => void refreshSpotifyStatus()}>
                              Refresh
                            </button>
                          </div>
                          {!spotifyConnected ? (
                            <div className="mt-3 space-y-3">
                              <p className="text-xs text-zinc-400">
                                Connect Spotify to play voting songs on your device.
                              </p>
                              <button className="neo-btn w-full" onClick={connectSpotify}>
                                Connect Spotify
                              </button>
                            </div>
                        ) : (
                          <div className="mt-3 space-y-3">
                            <p className="text-xs text-emerald-300">Spotify connected.</p>
                            <div className="flex flex-wrap gap-2">
                              <button className="neo-btn-secondary px-3 py-1.5 text-xs" onClick={connectSpotify}>
                                Reconnect Spotify
                              </button>
                            </div>
                            <select
                              className="neo-input"
                              value={spotifySelectedDeviceId}
                              onChange={(event) => void saveSpotifyDevice(event.target.value)}
                            >
                              <option value="">Select Spotify device</option>
                              {spotifyDevices.map((device) => (
                                <option key={device.id} value={device.id}>
                                  {device.name} {device.isActive ? "(Active)" : ""}
                                </option>
                              ))}
                            </select>
                            {spotifyDevices.length === 0 ? (
                              <p className="text-xs text-amber-200">
                                No Spotify devices found yet. Open Spotify on your phone/computer, then Refresh.
                              </p>
                            ) : null}
                            {spotifyLoading ? (
                              <span className="text-xs text-zinc-500">Loading devices...</span>
                            ) : null}
                            <p className="text-xs text-zinc-500">Keep Spotify open on this device.</p>
                          </div>
                          )}
                        </div>
                      </div>
                      {isHost ? null : (
                        <p className="mt-2 text-sm text-zinc-400">Waiting for host action.</p>
                      )}
                    </div>
                  ) : null}

                  {partyState.phase === "ended" ? (
                    <div className="neo-panel mt-6 p-4">
                      <h3 className="text-lg font-semibold">Final Leaderboard</h3>
                      <ol className="mt-3 space-y-2 text-sm">
                        {partyState.leaderboard.map((entry, index) => (
                          <li key={entry.id} className="flex items-center justify-between">
                            <span>
                              #{index + 1} {entry.username}
                            </span>
                            <span className="text-zinc-300">{entry.score} pts</span>
                          </li>
                        ))}
                      </ol>
                      <button
                        className="neo-btn-secondary mt-4"
                        onClick={leaveSession}
                      >
                        Back to landing page
                      </button>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="mt-4 text-sm text-zinc-400">Connecting to party...</p>
              )}
            </div>
          </section>
        ) : null}
      </main>
    </div>
  );
}

export default App;
