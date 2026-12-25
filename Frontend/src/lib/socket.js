import { io } from "socket.io-client";
import { API_ORIGIN, currentToken } from "./api.js";

/**
 * Single shared Socket.IO connection for the whole app.
 * AuthContext calls connectSocket()/disconnectSocket() as the session
 * changes; pages/components just subscribe with `onSocketEvent`.
 */
let socket = null;

// Kept separately from the socket: a page can subscribe before the connection
// exists, because child effects run before the AuthContext effect.
const listeners = new Set();

export function connectSocket(accessToken) {
  socket?.disconnect();
  socket = io(API_ORIGIN, {
    auth: (send) => send({ token: currentToken(accessToken) }),
    withCredentials: true,
    transports: ["websocket", "polling"],
  });
  listeners.forEach(([event, handler]) => socket.on(event, handler));
}

/** The server refuses expired tokens, so try again once a new one arrives. */
export function reconnectSocket() {
  if (socket && !socket.connected) socket.connect();
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

/**
 * Subscribe to a socket event for the lifetime of a component.
 * Usage inside a useEffect:
 *   useEffect(() => onSocketEvent("claim:updated", handler), [handler]);
 * Returns an unsubscribe function, so it can be returned directly as a
 * useEffect cleanup.
 */
export function onSocketEvent(event, handler) {
  const listener = [event, handler];
  listeners.add(listener);
  socket?.on(event, handler);
  return () => {
    listeners.delete(listener);
    socket?.off(event, handler);
  };
}
