import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { compileBlocks } from '../lib/compile-blocks.ts';
import { BLOCK_PROJECTS } from '../maticjs/checks/built-pages.ts';
import { nodeEntry, outDir, packageRoot } from '../paths.ts';

describe('built-page compile', () => {
  it('fails a block that does not compile, naming its page and block', async () => {
    const failures = await compileBlocks({
      programs: [
        {
          code: "const n: number = 'a';",
          page: 'tools/matic-js/start/page',
          title: 'examples/n.ts'
        }
      ],
      // Only the project that takes this block: tsc reports a project with no file as an error.
      projects: BLOCK_PROJECTS.filter((p) => p.dir === ''),
      // Inside the ignored intermediates, apart from the build's own work directory, so a
      // build that runs at the same time is not disturbed.
      workDir: path.join(outDir, 'compile-test'),
      packageRoot,
      tsc: nodeEntry.tsc
    });
    expect(failures).length(1);
    expect(failures[0]).property('file', 'tools/matic-js/start/page');
    expect(failures[0]).property('rule', 'compile');
    expect(failures[0])
      .property('message')
      .match(/^examples\/n\.ts: block-001\.ts.*error TS2322/);
  });
});
