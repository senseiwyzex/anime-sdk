import {
  HttpClient,
  startServer,
  GogoanimeProvider,
} from './dist/index.js';

const http = new HttpClient({ timeoutMs: 30000 });
const cacheStore = new Map<string, unknown>();

startServer({
  providers: [new GogoanimeProvider(http)],
  port: Number(process.env.PORT ?? 3000),
  proxy: true,
  cache: {
    get: (key) => cacheStore.get(key),
    set: (key, value) => void cacheStore.set(key, value),
  },
});
