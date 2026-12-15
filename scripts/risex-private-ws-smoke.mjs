// SOLO LECTURA. Autentica y escucha durante 20 s; no coloca ni cancela órdenes.
// Dentro del contenedor: node scripts/risex-private-ws-smoke.mjs
import { createRisexPrivateStream } from '../server/engine/venues/risex-private-stream.js';

const account = process.env.FS_RISEX_ACCOUNT;
const signerKey = process.env.FS_RISEX_SIGNER_KEY;
if (!account || !signerKey) throw new Error('Faltan FS_RISEX_ACCOUNT y FS_RISEX_SIGNER_KEY en el entorno');
const stream = createRisexPrivateStream({ account, signerKey, log: console.log });
const finish = () => {
  const stats = stream.stats();
  console.log(JSON.stringify(stats));
  stream.stop();
  process.exitCode = stats.positionsReady && stats.fillsSince != null && stats.errors === 0 ? 0 : 1;
};
stream.start();
const timeout = setTimeout(finish, 20_000);
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { clearTimeout(timeout); stream.stop(); });
