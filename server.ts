import {
  HttpClient,
  startServer,
  GogoanimeProvider,
  AnikotoProvider,
  AllmangaProvider,
  MangadexProvider,
  GoyabuProvider,
} from './dist/index.js';

// HTTP istemcisi (30 saniye zaman aşımı)
const http = new HttpClient({ timeoutMs: 30000 });

// Bellek içi cache depolama
const cacheStore = new Map<string, unknown>();

// Sunucuyu başlat
startServer({
  providers: [
    new GogoanimeProvider(http),
    new AnikotoProvider(http),
    new AllmangaProvider(http),
    new MangadexProvider(http),
    new GoyabuProvider(http),
  ],
  port: Number(process.env.PORT ?? 3000),
  proxy: true,
  cache: {
    get: (key) => cacheStore.get(key),
    set: (key, value) => void cacheStore.set(key, value),
  },
});
