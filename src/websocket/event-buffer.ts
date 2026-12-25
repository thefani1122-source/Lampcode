/**
 * Where a build's events wait for a client that connects late or refreshes.
 *
 * On the web: a Redis list per room, one hour, read back by `join_session` in
 * build-handler.ts. The desktop window's engine (`lampcode serve`) has no
 * Redis — and needs none, being one process — so it installs the in-memory
 * buffer below, and a window that reloads mid-turn still gets the turn so far.
 * Without it the closed client rejected every write and every read, and a
 * reload showed an empty chat while the agent kept working.
 */
import { createRedis } from "../lib/redis.js";

export interface EventBuffer {
  append(room: string, entry: string, ttlSeconds: number): Promise<void>;
  /** Oldest first. */
  read(room: string): Promise<string[]>;
}

let redisBuffer: EventBuffer | null = null;
function redisEventBuffer(): EventBuffer {
  if (redisBuffer !== null) return redisBuffer;
  const redis = createRedis();
  redisBuffer = {
    append: async (room, entry, ttlSeconds) => {
      // rpush, not lpush: read() returns lrange(0, -1), which must be
      // chronological or file_write → complete replays out of order.
      await redis.multi().rpush(`buffer:${room}`, entry).expire(`buffer:${room}`, ttlSeconds).exec();
    },
    read: (room) => redis.lrange(`buffer:${room}`, 0, -1),
  };
  return redisBuffer;
}

/** One process's buffer. Bounded per room and in rooms, and expiring, because
 *  a window left open for a week must not hold every token it ever streamed. */
export function memoryEventBuffer(opts: { maxPerRoom?: number; maxRooms?: number; now?: () => number } = {}): EventBuffer {
  const maxPerRoom = opts.maxPerRoom ?? 20_000;
  const maxRooms = opts.maxRooms ?? 50;
  const now = opts.now ?? Date.now;
  const rooms = new Map<string, { entries: string[]; expiresAt: number }>();
  return {
    append: async (room, entry, ttlSeconds) => {
      let r = rooms.get(room);
      if (r === undefined || r.expiresAt <= now()) {
        r = { entries: [], expiresAt: 0 };
        rooms.delete(room);
        rooms.set(room, r);
        // Oldest room out first: Map keeps insertion order.
        while (rooms.size > maxRooms) rooms.delete(rooms.keys().next().value as string);
      }
      r.entries.push(entry);
      if (r.entries.length > maxPerRoom) r.entries.splice(0, r.entries.length - maxPerRoom);
      r.expiresAt = now() + ttlSeconds * 1000;
    },
    read: async (room) => {
      const r = rooms.get(room);
      if (r === undefined || r.expiresAt <= now()) return [];
      return [...r.entries];
    },
  };
}

let installed: EventBuffer | null = null;

export function setEventBuffer(buffer: EventBuffer | null): () => void {
  const previous = installed;
  installed = buffer;
  return () => {
    installed = previous;
  };
}

export function eventBuffer(): EventBuffer {
  return installed ?? redisEventBuffer();
}
