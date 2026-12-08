import {
  createClient,
  createCluster,
  ClientClosedError,
  RootNodesUnavailableError,
} from "redis";
import { RttAccumulator } from "./metrics";
import { RateLimiter } from "./rateLimiter";
import seedrandom from "seedrandom";

interface RunningRef {
  value: boolean;
}

interface MessagesRef {
  value: number;
}

interface CommandStats {
  set: number;
  get: number;
  hSet: number;
  hGet: number;
}

async function commanderRoutine(
  dataSize: number,
  client: ReturnType<typeof createCluster> | ReturnType<typeof createClient>,
  isRunningRef: RunningRef,
  totalMessagesRef: MessagesRef,
  getKeys: Array<string>,
  setKeys: Array<string>,
  hgetKeys: Array<string>,
  hsetKeys: Array<string>,
  hashField: string,
  rttAccumulator?: RttAccumulator | null,
  rateLimiter?: RateLimiter | null,
  options?: {
    readOnly: boolean;
    reconnectInterval: number;
    seed: string;
    onRedisError: (error: unknown) => void;
    onConnect: () => void;
  },
): Promise<CommandStats> {
  const commandStats: CommandStats = { set: 0, get: 0, hSet: 0, hGet: 0 };
  try {
    await client.connect();
    options?.onConnect();
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "BENCHMARK_STOPPED" ||
      (!isRunningRef.value && error instanceof RootNodesUnavailableError)
    )
      return commandStats;
    throw error;
  }
  const random = options ? seedrandom(options.seed) : Math.random;
  let sinceReconnect = 0;

  const payload = "A".repeat(dataSize);
  let commandType: number = 0;
  while (isRunningRef.value) {
    try {
      if (rateLimiter) {
        await rateLimiter.acquire();
      }

      commandType = options?.readOnly
        ? random() < 0.5
          ? 1
          : 3
        : Math.floor(random() * 4);
      let rtt = 0;

      let startTime: number = 0;
      let endTime: number = 0;

      switch (commandType) {
        case 0:
          const setKey = setKeys[Math.floor(random() * setKeys.length)];

          startTime = performance.now();
          await client.set(setKey, payload);
          endTime = performance.now();

          commandStats.set++;
          break;
        case 1:
          const getKey = getKeys[Math.floor(random() * getKeys.length)];

          startTime = performance.now();
          await client.get(getKey);
          endTime = performance.now();

          commandStats.get++;
          break;
        case 2:
          const hsetKey = hsetKeys[Math.floor(random() * hsetKeys.length)];

          startTime = performance.now();
          await client.hSet(hsetKey, hashField, payload);
          endTime = performance.now();

          commandStats.hSet++;
          break;
        case 3:
          const hgetKey = hgetKeys[Math.floor(random() * hgetKeys.length)];

          startTime = performance.now();
          await client.hGet(hgetKey, hashField);
          endTime = performance.now();

          commandStats.hGet++;
          break;
      }

      rtt = endTime - startTime;

      if (rttAccumulator && rtt > 0) {
        rttAccumulator.add(rtt);
      }

      totalMessagesRef.value++;
      sinceReconnect++;
      if (
        options?.reconnectInterval &&
        sinceReconnect >= options.reconnectInterval &&
        isRunningRef.value
      ) {
        await client.disconnect();
        await client.connect();
        options.onConnect();
        sinceReconnect = 0;
      }
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException).code === "BENCHMARK_STOPPED" ||
        (!isRunningRef.value && err instanceof RootNodesUnavailableError)
      )
        return commandStats;
      options?.onRedisError(err);
      if (!client.isOpen || err instanceof ClientClosedError) throw err;
      console.error(
        `Error sending command type ${commandType}:`,
        err instanceof Error ? err.message : "unknown error",
      );
    }
  }

  return commandStats;
}

export { commanderRoutine, CommandStats };
