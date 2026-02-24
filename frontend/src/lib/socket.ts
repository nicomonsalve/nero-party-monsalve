import { io } from "socket.io-client";

const configuredSocketUrl = import.meta.env.VITE_SOCKET_URL?.trim();
const SOCKET_URL =
  configuredSocketUrl && configuredSocketUrl.length > 0
    ? configuredSocketUrl
    : `${window.location.protocol}//${window.location.hostname}:3000`;

export const socket = io(SOCKET_URL, {
  autoConnect: false,
});
