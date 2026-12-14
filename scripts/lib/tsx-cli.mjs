// O npm deixa em node_modules/.bin/tsx um shim com shebang. No Windows esse
// arquivo não é executável: spawnSync devolve EINVAL e o motor nem inicia.
// O CLI real é JavaScript; quem executa é o node.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function tsxCliPath(root) {
  return join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

export function tsxSpawn(root, scriptArgs) {
  const cli = tsxCliPath(root);
  return {
    command: process.execPath,
    args: [cli, ...scriptArgs],
    missing: !existsSync(cli),
  };
}
