import { startServer } from '../src/server/index.js';
import * as Providers from '../src/index.js';

// Tüm provider'ları otomatik olarak bulur ve başlatır
const activeProviders = Object.values(Providers)
  .filter((Item: any) => typeof Item === 'function' && Item.prototype?.id)
  .map((ProviderClass: any) => new ProviderClass());

// Orijinal sunucuyu başlatır
const server = startServer({
  providers: activeProviders,
  proxy: true,
});

// Vercel isteklerini doğrudan sunucuya iletir
export default (req: any, res: any) => {
  server.emit('request', req, res);
};
