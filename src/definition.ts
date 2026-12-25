import type { WorldDefinition } from 'cortico/world.ts';
import { DUO_DEFAULTS, DUO_WORLD_ID, duoConfigOptions, type DuoConfigSection } from './config.ts';
import { DUO_DESCRIBE } from './tools.ts';
import { DuoWorld } from './world.ts';

export const DUO_WORLD_DEF: WorldDefinition<DuoConfigSection> = {
  id: DUO_WORLD_ID,
  label: '双宠同居',
  defaults: () => structuredClone(DUO_DEFAULTS()),
  create: (ctx) =>
    new DuoWorld({
      cfg: ctx.cfg,
      dataDir: ctx.dataDir,
      botDir: ctx.botDir,
      packageDir: ctx.packageDir,
      repoRoot: ctx.repoRoot,
      botName: ctx.botName,
      persist: ctx.persist,
    }),
  describe: DUO_DESCRIBE,
  configOptions: duoConfigOptions,
};
