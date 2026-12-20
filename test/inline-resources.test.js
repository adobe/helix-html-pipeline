/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import assert from 'assert';
import { JSDOM } from 'jsdom';
import { h } from 'hastscript';
import { select } from 'hast-util-select';
import { htmlPipe, PipelineRequest, PipelineState } from '../src/index.js';
import inlineResources from '../src/steps/inline-resources.js';
import { computeContentPathKey } from '../src/steps/set-x-surrogate-key-header.js';
import { StaticS3Loader } from './StaticS3Loader.js';

const DATE = 'Thu, 26 Nov 2026 10:00:00 GMT';
const NEWER = 'Thu, 26 Nov 2026 11:00:00 GMT';

function fragmentLink(path = '/fragments/card') {
  return `[${path}](${path})`;
}

function fragmentBlock(path = '/fragments/card') {
  const cell = fragmentLink(path);
  const width = Math.max('Fragment'.length, cell.length);
  const border = `+${'-'.repeat(width + 2)}+`;
  return `${border}\n| ${'Fragment'.padEnd(width)} |\n+${'='.repeat(width + 2)}+\n| ${cell.padEnd(width)} |\n${border}\n`;
}

function setup(rendering = {}, options = {}) {
  const loads = [];
  const warnings = [];
  const s3Loader = new StaticS3Loader();
  const getObject = s3Loader.getObject.bind(s3Loader);
  s3Loader.getObject = (bucket, key) => {
    loads.push(`${bucket}/${key}`);
    return getObject(bucket, key);
  };
  const partition = options.partition || 'live';
  const put = (path, body, headers = {}) => s3Loader.reply(
    'helix-content-bus',
    `content-id/${partition}${path}`,
    { status: 200, body, headers: new Map(Object.entries({ 'last-modified': DATE, ...headers })) },
  );
  const config = {
    contentBusId: 'content-id',
    owner: 'owner',
    repo: 'repo',
    ref: 'main',
    features: { rendering: { version: 2, ...rendering } },
    metadata: {
      [partition]: {
        data: {
          '/': [{ key: 'nav', value: '/nav' }, { key: 'footer', value: '/footer' }],
        },
      },
    },
    ...options.config,
  };
  const state = new PipelineState({
    config,
    org: 'org',
    site: 'site',
    ref: 'main',
    path: options.path || '/',
    partition,
    s3Loader,
    log: {
      ...console,
      warn: (message) => warnings.push(message),
    },
  });
  put('/index.md', `# Parent\n\n---\n\n${fragmentBlock()}`);
  put('/nav.md', '# Navigation\n');
  put('/footer.md', '# Footer\n');
  put('/fragments/card.md', '# Card\n', { 'last-modified': NEWER });
  put('/content/card.md', '# Card\n', { 'last-modified': NEWER });
  const req = new PipelineRequest(`https://main--repo--owner.aem.live${state.info.originalPath}`, {
    method: options.method || 'GET',
  });
  return {
    state, req, put, loads, warnings, s3Loader,
  };
}

async function run(fixture) {
  const res = await htmlPipe(fixture.state, fixture.req);
  const { document } = new JSDOM(res.body).window;
  return { res, document };
}

describe('Server-side content inlining', () => {
  for (const [version, created, enabled] of [
    [1, undefined, false],
    [1, '2026-05-01', false],
    [1.9, '2026-05-01', false],
    [undefined, undefined, false],
    [undefined, '2026-04-30', false],
    [undefined, '2026-05-01', true],
    [2, '2026-04-30', true],
    [3, '2026-04-30', true],
  ]) {
    it(`gates all inlining with rendering version ${version} and creation date ${created}`, async () => {
      const fixture = setup({
        version, inlineNav: true, inlineFooter: true, inlineFragments: true,
      }, { config: { created } });
      fixture.put('/index.md', `# Parent\n\n---\n\n${fragmentLink()}\n\n${fragmentBlock()}`);
      const { res, document } = await run(fixture);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(document.querySelector('header').children.length, enabled ? 1 : 0);
      assert.strictEqual(document.querySelector('footer').children.length, enabled ? 1 : 0);
      assert.strictEqual(document.querySelectorAll('main h1#card').length, enabled ? 2 : 0);
      assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, enabled ? 0 : 1);
      assert.strictEqual(document.querySelectorAll('p > a[href="/fragments/card"]').length, enabled ? 0 : 1);
      assert.strictEqual(fixture.loads.length, enabled ? 4 : 1);
      assert.strictEqual(res.headers.get('x-warning'), undefined);
      assert.strictEqual(document.querySelector('[data-error]'), null);
    });
  }

  it('does not inline the nav without server-side section metadata processing', async () => {
    const fixture = setup({ version: 1, inlineNav: true });
    fixture.put('/nav.md', '# Navigation\n\n| Section Metadata | |\n| --- | --- |\n| Style | Dark |\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('header').children.length, 0);
    assert.strictEqual(document.querySelector('.section-metadata'), null);
    assert.strictEqual(fixture.loads.length, 1);
  });

  describe('with server-side section metadata processing', () => {
    const metadata = '| Section Metadata | |\n| --- | --- |\n| Style | Dark |\n';

    it('keeps both parent and fragment section metadata on their own sections', async () => {
      const fixture = setup({ version: undefined, inlineFragments: true }, { config: { created: '2026-05-01' } });
      fixture.put('/index.md', `# Parent\n\n${fragmentBlock()}\n${metadata}`);
      fixture.put('/fragments/card.md', `# Card\n\n${metadata.replace('Dark', 'Light')}`);
      const { document } = await run(fixture);
      assert.ok(document.querySelector('main > div.dark > .fragment[data-src="/fragments/card"] > div.light > h1#card'));
      assert.strictEqual(document.querySelector('.section-metadata'), null);
    });
  });

  it('is disabled by default and leaves the response unchanged', async () => {
    const fixture = setup();
    const { res, document } = await run(fixture);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(document.querySelector('header').children.length, 0);
    assert.strictEqual(document.querySelector('footer').children.length, 0);
    assert.ok(document.querySelector('a[href="/fragments/card"]'));
    assert.strictEqual(fixture.loads.length, 1);
    assert.strictEqual(res.headers.get('last-modified'), DATE);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('returns before touching the response when no inline flag is enabled', async () => {
    for (const rendering of [{}, { inlineFragments: true, version: 1 }]) {
      const fixture = setup(rendering);
      const res = { status: 200, headers: new Map() };
      // eslint-disable-next-line no-await-in-loop
      await inlineResources(fixture.state, fixture.req, res, () => assert.fail('rendered a dependency'));
      assert.strictEqual(res.document, undefined);
      assert.strictEqual(res.headers.size, 0);
    }
  });

  it('accepts false and preserves both generic links and authored blocks', async () => {
    const results = await Promise.all([{}, { inlineFragments: false }].map(async (rendering) => {
      const fixture = setup(rendering);
      fixture.put('/index.md', `# Parent\n\n${fragmentLink()}\n\n${fragmentBlock()}`);
      const { res, document } = await run(fixture);
      assert.strictEqual(res.status, 200);
      assert.ok(document.querySelector('p > a[href="/fragments/card"]'));
      assert.ok(document.querySelector('.fragment:not([data-src]) a[href="/fragments/card"]'));
      assert.strictEqual(fixture.loads.length, 1);
      return res.body;
    }));
    assert.strictEqual(results[0], results[1]);
  });

  describe('Fragment inline limit', () => {
    for (const limits of [{}, { rendering: {} }, { rendering: { maxFragments: null } }]) {
      it(`defaults to 10 with incomplete limits configuration ${JSON.stringify(limits)}`, async () => {
        const fixture = setup({ inlineFragments: true }, {
          config: { limits },
        });
        fixture.put('/index.md', Array(11).fill(fragmentBlock()).join('\n'));
        const { document } = await run(fixture);
        assert.strictEqual(document.querySelectorAll('h1#card').length, 10);
        assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, 1);
      });
    }

    it('does not enable fragment inlining when only the root limit is configured', async () => {
      const fixture = setup({}, { config: { limits: { rendering: { maxFragments: 1 } } } });
      const { document } = await run(fixture);
      assert.ok(document.querySelector('.fragment:not([data-src])'));
      assert.strictEqual(document.querySelector('h1#card'), null);
      assert.strictEqual(fixture.loads.length, 1);
    });

    for (const source of [fragmentBlock, fragmentLink]) {
      for (const shared of [false, true]) {
        for (const count of [9, 10, 11]) {
          it(`defaults to 10 occurrences for ${count} ${shared ? 'shared' : 'standalone'} ${source === fragmentBlock ? 'blocks' : 'links'}`, async () => {
            const fixture = setup({ inlineFragments: true });
            const fragments = Array(count).fill(source()).join(shared ? '\n\n' : '\n\n---\n\n');
            fixture.put('/index.md', `# Page with inline fragments\n\n---\n\n${fragments}`);
            const { document, res } = await run(fixture);
            assert.strictEqual(document.querySelectorAll('main h1#card').length, Math.min(count, 10));
            assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, Math.max(count - 10, 0));
            assert.strictEqual(fixture.loads.length, 2);
            assert.strictEqual(res.headers.get('x-warning'), undefined);
          });
        }
      }
    }

    it('limits distinct loads in document order without counting nonmatching links or unsupported paths', async () => {
      const fixture = setup({ inlineFragments: true }, {
        config: { limits: { rendering: { maxFragments: 2 } } },
      });
      fixture.put('/index.md', `${fragmentLink('/other')}\n\n${fragmentBlock('relative/unsupported')}\n${fragmentLink('/fragments/one')}\n\n${fragmentBlock('/fragments/two')}\n${fragmentBlock('/fragments/three')}`);
      fixture.put('/fragments/one.md', '# One\n');
      fixture.put('/fragments/two.md', '# Two\n');
      fixture.put('/fragments/three.md', '# Three\n', { 'last-modified': NEWER });
      const { document, res } = await run(fixture);
      assert.ok(document.querySelector('h1#one'));
      assert.ok(document.querySelector('h1#two'));
      assert.strictEqual(document.querySelector('h1#three'), null);
      assert.ok(document.querySelector('.fragment:not([data-src]) a[href="/fragments/three"]'));
      assert.strictEqual(fixture.loads.length, 3);
      assert.ok(!fixture.loads.some((load) => load.endsWith('/fragments/three.md')));
      assert.strictEqual(res.headers.get('last-modified'), DATE);
      assert.strictEqual(res.headers.get('x-warning'), undefined);
      const key = await computeContentPathKey({
        contentBusId: 'content-id', info: { path: '/fragments/three' },
      });
      assert.ok(!res.headers.get('x-surrogate-key').split(' ').includes(key));
    });

    it('supports a configured limit above the default', async () => {
      const fixture = setup({ inlineFragments: true }, {
        config: { limits: { rendering: { maxFragments: 12 } } },
      });
      fixture.put('/index.md', Array(13).fill(fragmentBlock()).join('\n'));
      const { document } = await run(fixture);
      assert.strictEqual(document.querySelectorAll('h1#card').length, 12);
      assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, 1);
      assert.strictEqual(fixture.loads.length, 2);
    });

    for (const [inlineFragments, version] of [[false, 2], [true, 1]]) {
      it(`ignores fragment limits with inlineFragments ${inlineFragments} and rendering version ${version}`, async () => {
        const fixture = setup({
          inlineNav: true,
          inlineFooter: true,
          inlineFragments,
          version,
        }, {
          config: { limits: { rendering: { maxFragments: 0 } } },
        });
        const { document, res } = await run(fixture);
        assert.strictEqual(!!document.querySelector('header h1'), version >= 2);
        assert.strictEqual(!!document.querySelector('footer h1'), version >= 2);
        assert.ok(document.querySelector('a[href="/fragments/card"]'));
        assert.strictEqual(document.querySelector('main h1#card'), null);
        assert.strictEqual(fixture.loads.length, version >= 2 ? 3 : 1);
        assert.deepStrictEqual(fixture.warnings, []);
        assert.strictEqual(res.headers.get('last-modified'), DATE);
        assert.strictEqual(res.headers.get('x-warning'), undefined);
      });
    }

    it('does not count header or footer loads against a positive fragment limit', async () => {
      const fixture = setup({
        inlineNav: true,
        inlineFooter: true,
        inlineFragments: true,
      }, {
        config: { limits: { rendering: { maxFragments: 1 } } },
      });
      const { document } = await run(fixture);
      assert.ok(document.querySelector('header h1'));
      assert.ok(document.querySelector('footer h1'));
      assert.ok(document.querySelector('main h1#card'));
      assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
      assert.strictEqual(fixture.loads.length, 4);
    });

    it('counts failed dependency attempts toward the limit', async () => {
      const fixture = setup({ inlineFragments: true }, {
        config: { limits: { rendering: { maxFragments: 1 } } },
      });
      fixture.put('/index.md', `${fragmentBlock('/fragments/missing')}\n${fragmentBlock()}`);
      const { document, res } = await run(fixture);
      assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, 2);
      assert.ok(!fixture.loads.some((load) => load.endsWith('/fragments/card.md')));
      assert.match(document.querySelector('.fragment:not([data-src])').getAttribute('data-error'), /failed to inline \/fragments\/missing/);
      assert.strictEqual(document.querySelectorAll('[data-error]').length, 1);
      assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
    });

    for (const linked of [true, false]) {
      it(`keeps overflow ${linked ? 'linked' : 'plain-text'} blocks client-loadable`, async () => {
        const fixture = setup({ inlineFragments: true }, {
          config: { limits: { rendering: { maxFragments: 1 } } },
        });
        const plainBlock = '+-----------------+\n| Fragment        |\n+=================+\n| /fragments/card |\n+-----------------+\n';
        fixture.put('/index.md', `${fragmentBlock()}\n\n${linked ? fragmentBlock() : plainBlock}`);
        const { document } = await run(fixture);
        const block = document.querySelector('.fragment:not([data-src])');
        assert.ok(block);
        if (linked) {
          assert.strictEqual(block.querySelector('a').getAttribute('href'), '/fragments/card');
        } else {
          assert.strictEqual(block.textContent.trim(), '/fragments/card');
        }
        assert.strictEqual(document.querySelectorAll('h1#card').length, 1);
        assert.strictEqual(fixture.loads.length, 2);
      });
    }

    it('uses a zero fragment limit without disabling header or footer inlining', async () => {
      const fixture = setup({
        inlineNav: true, inlineFooter: true, inlineFragments: true,
      }, {
        config: { limits: { rendering: { maxFragments: 0 } } },
      });
      const { document } = await run(fixture);
      assert.ok(document.querySelector('header h1'));
      assert.ok(document.querySelector('footer h1'));
      assert.strictEqual(document.querySelector('main h1#card'), null);
      assert.ok(document.querySelector('.fragment:not([data-src]) a[href="/fragments/card"]'));
      assert.strictEqual(fixture.loads.length, 3);
      assert.deepStrictEqual(fixture.warnings, []);
    });
  });

  describe('Generic link and fragment block HTML parity', () => {
    const path = '/fragments/card';
    const link = `[${path}](${path})`;
    const metadata = '| Section Metadata | |\n| --- | --- |\n| Style | Red |\n| Foo | parent |\n';
    const content = '# First\n\nFirst paragraph.\n\n| Section Metadata | |\n| --- | --- |\n| Style | Highlight |\n| Foo | fragment |\n\n---\n\n| Cards |\n| --- |\n| Card content |\n\n![Image](./media_image.png)\n';
    for (const [name, parent, limits, missing = false] of [
      ['standalone section', (fragment) => fragment],
      ['standalone section with comments', (fragment) => `<!-- Parent comment -->\n\n${fragment}`],
      ['standalone section with parent metadata', (fragment) => `${fragment}\n\n${metadata}`],
      ['shared section with parent metadata', (fragment) => `# Before\n\n${fragment}\n\nAfter.\n\n${metadata}`],
      ['multiple shared references', (fragment) => `${fragment}\n\n${fragment}`],
      ['multiple standalone references', (fragment) => `${fragment}\n\n---\n\n${fragment}`],
      ['overflow in a shared section', (fragment) => `${fragment}\n\n${fragment}`, { rendering: { maxFragments: 1 } }],
      ['overflow in standalone sections', (fragment) => `${fragment}\n\n---\n\n${fragment}`, { rendering: { maxFragments: 1 } }],
      ['zero-limit fallback', (fragment) => fragment, { rendering: { maxFragments: 0 } }],
      ['failed standalone dependency', (fragment) => fragment, undefined, true],
      ['failed shared dependency', (fragment) => `Before.\n\n${fragment}\n\nAfter.`, undefined, true],
    ]) {
      it(`produces identical HTML for a ${name}`, async () => {
        const results = await Promise.all([link, fragmentBlock(path)].map(async (fragment) => {
          const fixture = setup({ version: 2, inlineFragments: true }, { config: { limits } });
          fixture.put('/index.md', `# Page with inline fragments\n\n---\n\n${parent(fragment)}`);
          fixture.put(`${path}.md`, content);
          if (missing) {
            fixture.s3Loader.reply('helix-content-bus', `content-id/live${path}.md`, {
              status: 404, body: '', headers: new Map(),
            });
          }
          const { res } = await run(fixture);
          assert.strictEqual(res.status, 200);
          return { res, loads: fixture.loads };
        }));
        assert.strictEqual(results[0].res.body, results[1].res.body);
        assert.deepStrictEqual([...results[0].res.headers], [...results[1].res.headers]);
        assert.deepStrictEqual(results[0].loads, results[1].loads);
      });
    }

    for (const pathWithSuffix of [
      '/fragments/card?test=1', '/fragments/card#inline',
    ]) {
      it(`produces identical HTML for a path with a query or hash: ${pathWithSuffix}`, async () => {
        const results = await Promise.all([
          fragmentLink(pathWithSuffix), fragmentBlock(pathWithSuffix),
        ].map(async (fragment) => {
          const fixture = setup({ inlineFragments: true });
          fixture.put('/index.md', `# Parent\n\n---\n\n${fragment}`);
          const { res, document } = await run(fixture);
          assert.strictEqual(res.status, 200);
          assert.ok(document.querySelector('.fragment[data-src="/fragments/card"] h1#card'));
          assert.strictEqual(fixture.loads.length, 2);
          return res.body;
        }));
        assert.strictEqual(results[0], results[1]);
      });
    }

    for (const resourcePath of [
      '/fragments/card.html', '/fragments/card.md', '/fragments/card.plain.html',
      '/fragments/missing.json',
    ]) {
      it(`preserves failed resource paths without normalizing their suffixes: ${resourcePath}`, async () => {
        const results = await Promise.all([fragmentLink(resourcePath), fragmentBlock(resourcePath)]
          .map(async (fragment) => {
            const fixture = setup({ inlineFragments: true });
            fixture.put('/index.md', `# Parent\n\n---\n\n${fragment}`);
            const { res, document } = await run(fixture);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(document.querySelector('h1#card'), null);
            assert.strictEqual(document.querySelector('.fragment:not([data-src]) a').getAttribute('href'), resourcePath);
            assert.ok(fixture.loads.length > 1);
            assert.ok(fixture.warnings.some((warning) => warning.includes(resourcePath)));
            assert.ok(document.querySelector('.fragment:not([data-src])').getAttribute('data-error').startsWith(`failed to inline ${resourcePath}:`));
            assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
            return res.body;
          }));
        assert.strictEqual(results[0], results[1]);
      });
    }

    for (const source of [
      '<a href="/fragments/card">/fragments/card</a>',
      '<p>\n  <a href="/fragments/card">/fragments/card</a>\n</p>',
    ]) {
      it(`normalizes a raw HTML fragment link: ${source}`, async () => {
        const results = await Promise.all([source, fragmentBlock()]
          .map(async (fragment) => {
            const fixture = setup({ inlineFragments: true }, {
              config: { limits: { rendering: { maxFragments: 1 } } },
            });
            fixture.put('/index.md', `# Parent\n\n---\n\n${fragmentBlock()}\n\n---\n\n${fragment}`);
            const { res } = await run(fixture);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(fixture.loads.length, 2);
            return res.body;
          }));
        assert.strictEqual(results[0], results[1]);
      });
    }
  });

  it('inlines header, footer, and fragment content and merges dependency keys and dates', async () => {
    const fixture = setup({
      inlineNav: true, inlineFooter: true, inlineFragments: true,
    });
    const { res, document } = await run(fixture);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(document.querySelector('header[data-src="/nav"] > div > h1').textContent, 'Navigation');
    assert.strictEqual(document.querySelector('footer[data-src="/footer"] > div > h1').textContent, 'Footer');
    assert.strictEqual(document.querySelector('header .fragment, footer .fragment'), null);
    assert.strictEqual(document.querySelector('main h1#card').textContent, 'Card');
    assert.strictEqual(document.querySelector('main a'), null);
    assert.strictEqual(document.querySelector('main p'), null);
    assert.strictEqual(document.querySelector('title').textContent, 'Parent');
    assert.strictEqual(res.headers.get('last-modified'), NEWER);
    const keys = res.headers.get('x-surrogate-key').split(' ');
    await Promise.all(['/', '/nav', '/footer', '/fragments/card'].map(async (path) => {
      assert.ok(keys.includes(await computeContentPathKey({
        contentBusId: 'content-id', info: { path },
      })));
    }));
    assert.strictEqual(keys.length, new Set(keys).size);
    assert.strictEqual(fixture.loads.length, 4);
  });

  for (const rendering of [{}, { inlineNav: true }]) {
    it(`replaces a custom x-surrogate-key header with the computed keys: ${JSON.stringify(rendering)}`, async () => {
      const fixture = setup(rendering, {
        config: { headers: { '/**': [{ key: 'x-surrogate-key', value: 'custom-key' }] } },
      });
      const { res } = await run(fixture);
      const keys = res.headers.get('x-surrogate-key').split(' ');
      assert.ok(!keys.includes('custom-key'));
      assert.strictEqual(keys.length, new Set(keys).size);
      const navKey = await computeContentPathKey({ contentBusId: 'content-id', info: { path: '/nav' } });
      assert.strictEqual(keys.includes(navKey), !!rendering.inlineNav);
    });
  }

  for (const [option, tag, other] of [
    ['inlineNav', 'header', 'footer'], ['inlineFooter', 'footer', 'header'],
  ]) {
    it(`supports independently enabled ${tag}`, async () => {
      const fixture = setup({ [option]: true });
      const { document } = await run(fixture);
      assert.ok(document.querySelector(`${tag} h1`));
      assert.strictEqual(document.querySelector(other).children.length, 0);
      assert.strictEqual(fixture.loads.length, 2);
    });
  }

  it('defaults to /nav and /footer when metadata is absent', async () => {
    const fixture = setup({ inlineNav: true, inlineFooter: true }, {
      config: { metadata: undefined },
    });
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('header h1').textContent, 'Navigation');
    assert.strictEqual(document.querySelector('footer h1').textContent, 'Footer');
    assert.strictEqual(fixture.loads.length, 3);
  });

  it('uses configured header metadata while defaulting only the missing footer metadata', async () => {
    const fixture = setup({ inlineNav: true, inlineFooter: true }, {
      config: {
        metadata: { live: { data: { '/': [{ key: 'nav', value: '/fragments/card' }] } } },
      },
    });
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('header h1').textContent, 'Card');
    assert.strictEqual(document.querySelector('footer h1').textContent, 'Footer');
    assert.strictEqual(fixture.loads.length, 3);
  });

  it('uses metadata authored on the page', async () => {
    const fixture = setup({ inlineNav: true });
    fixture.put('/index.md', '# Parent\n\n| Metadata | |\n| --- | --- |\n| nav | /fragments/card |\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('header h1').textContent, 'Card');
  });

  it('ignores header/footer queries and hashes like the client and loads the target once', async () => {
    const fixture = setup({ inlineNav: true, inlineFooter: true }, {
      config: {
        metadata: {
          live: { data: { '/': [{ key: 'nav', value: '/nav?v=1#top' }, { key: 'footer', value: '/nav?v=2' }] } },
        },
      },
    });
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('header h1').textContent, 'Navigation');
    assert.strictEqual(document.querySelector('footer h1').textContent, 'Navigation');
    assert.strictEqual(fixture.loads.filter((load) => load.endsWith('/nav.md')).length, 1);
    assert.strictEqual(document.querySelector('[data-error]'), null);
  });

  it('deduplicates targets across fragments and header/footer while preserving independent trees', async () => {
    const fixture = setup({
      inlineNav: true, inlineFooter: true, inlineFragments: true,
    }, {
      config: {
        metadata: {
          live: { data: { '/': [{ key: 'nav', value: '/shared' }, { key: 'footer', value: '/shared' }] } },
        },
      },
    });
    fixture.put('/index.md', `# Parent\n\n---\n\n${fragmentBlock('/shared')}\n---\n\n${fragmentBlock('/shared')}`);
    fixture.put('/shared.md', '# Shared\n\n[Child](/nested#inline)\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelectorAll('h1#shared').length, 4);
    assert.strictEqual(document.querySelectorAll('a[href="/nested#inline"]').length, 4);
    assert.strictEqual(fixture.loads.filter((load) => load.endsWith('/shared.md')).length, 1);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('inlines a self-reference only once', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Parent\n\n---\n\n${fragmentBlock('/')}`);
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelectorAll('h1').length, 2);
    assert.ok(document.querySelector('a[href="/"]'));
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('does not use queries or hashes as generic fragment markers', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Parent\n\n${fragmentLink('/content/card#inline')}\n\n${fragmentLink('/other?path=/fragments/')}\n`);
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('h1#card'), null);
    assert.ok(document.querySelector('a[href="/content/card#inline"]'));
    assert.ok(document.querySelector('a[href="/other?path=/fragments/"]'));
    assert.strictEqual(fixture.loads.length, 1);
  });

  for (const block of [false, true]) {
    for (const [name, href, genericExpected] of [
      ['fragment marker', '/fragments/card', true],
      ['nested fragment marker', '/inlines/fragments/card', true],
      ['nonmatching path', '/content/card', false],
      ['marker lookalike', '/fragmentsfoo/card', false],
      ['missing trailing slash', '/fragments', false],
    ]) {
      it(`${block ? 'inlines an explicit fragment block with' : 'filters a generic link with'} a ${name}`, async () => {
        const fixture = setup({ inlineFragments: true });
        const markdown = block
          ? fragmentBlock(href)
          : fragmentLink(href);
        fixture.put('/index.md', markdown);
        fixture.put(`${href}.md`, '# Card\n');
        const { document } = await run(fixture);
        const inlined = block || genericExpected;
        assert.strictEqual(document.querySelector('h1#card') !== null, inlined);
        assert.strictEqual(document.querySelector(`a[href="${href}"]`) !== null, !inlined);
        assert.strictEqual(document.querySelector('.fragment:not([data-src])') !== null, block && !inlined);
        assert.strictEqual(fixture.loads.length, inlined ? 2 : 1);
      });
    }
  }

  it('leaves unmarked generic links unchanged', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '[/content/card](/content/card)\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('a[href="/content/card"]'));
    assert.strictEqual(fixture.loads.length, 1);
  });

  for (const path of ['/content/', '/content/card']) {
    it(`supports the header dependency path ${path}`, async () => {
      const fixture = setup({ inlineNav: true }, {
        config: { metadata: { live: { data: { '/': [{ key: 'nav', value: path }] } } } },
      });
      fixture.put('/content/index.md', '# Directory\n');
      const { document } = await run(fixture);
      assert.ok(document.querySelector(`header h1#${path.endsWith('/') ? 'directory' : 'card'}`));
      assert.strictEqual(fixture.loads.length, 2);
    });
  }

  for (const [name, markdown] of [
    ['paragraph', '# Parent\n\n---\n\n[Card](/fragments/card)\n'],
    ['block cell', '# Parent\n\n| Columns |\n| --- |\n| [Card](/fragments/card) |\n'],
    ['raw', '# Parent\n\n---\n\n<a href="/fragments/card"> /fragments/card/ </a>\n'],
  ]) {
    it(`leaves a ${name} link unchanged when its text is not its path`, async () => {
      const fixture = setup({ inlineFragments: true });
      fixture.put('/index.md', markdown);
      const { document } = await run(fixture);
      assert.ok(document.querySelector('main a[href="/fragments/card"]'));
      assert.strictEqual(document.querySelector('.fragment'), null);
      assert.strictEqual(fixture.loads.length, 1);
    });
  }

  it('inlines a link whose text matches its path after trimming', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Parent\n\n---\n\n<p><a href="/fragments/card">\n  /fragments/card\n</a></p>\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('.fragment[data-src="/fragments/card"] h1#card'));
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('inlines a bare link that is alone in its section', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Parent\n');
    const { res } = await run(fixture);
    // Markdown wraps raw links in paragraphs; test a bare link in the rendered HAST directly.
    const section = h('div', [h('a', { href: '/fragments/card' }, '/fragments/card')]);
    res.document = { type: 'root', children: [h('main', [section])] };
    await inlineResources(fixture.state, fixture.req, res, htmlPipe);
    const [block] = section.children;
    assert.strictEqual(block.properties.dataSrc, '/fragments/card');
    assert.ok(select('h1#card', block));
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('leaves a bare link unchanged when it is not alone in its section', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Parent\n');
    const { res } = await run(fixture);
    // Markdown wraps raw links in paragraphs; test a bare link in the rendered HAST directly.
    const link = h('a', { href: '/fragments/card' }, '/fragments/card');
    const section = h('div', [h('h1', 'Parent'), link]);
    res.document = { type: 'root', children: [h('main', [section])] };
    await inlineResources(fixture.state, fixture.req, res, htmlPipe);
    assert.deepStrictEqual(section.children.map((node) => node.tagName), ['h1', 'a']);
    assert.strictEqual(fixture.loads.length, 1);
  });

  it('preserves surrounding text when the link is not alone', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Parent\n\nBefore ${fragmentLink()} after\n`);
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('main p').textContent, 'Before /fragments/card after');
    assert.strictEqual(fixture.loads.length, 1);
  });

  it('leaves fragment links in block cells for the client', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Parent\n\n| Columns | |\n| --- | --- |\n| ${fragmentLink()} | Before ${fragmentLink('/fragments/other')} after |\n`);
    const { document } = await run(fixture);
    const cells = document.querySelectorAll('.columns > div > div');
    assert.ok(cells[0].querySelector('a[href="/fragments/card"]'));
    assert.ok(cells[1].querySelector('a[href="/fragments/other"]'));
    assert.strictEqual(document.querySelector('.fragment'), null);
    assert.strictEqual(fixture.loads.length, 1);
  });

  it('leaves paragraphs with multiple links, empty paragraphs, and anchors without href unchanged', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Parent\n\n${fragmentLink()} ${fragmentLink('/fragments/other')}\n\n<p> </p>\n\n<p><a>/fragments/card</a></p>\n`);
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelectorAll('main a').length, 3);
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 1);
  });

  it('inlines plain-text paths in explicit fragment blocks without a fragment marker', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| /content/card |\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('main > div > .fragment[data-src="/content/card"] > div > h1#card'));
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('puts all fragment sections, with their metadata, inside the fragment block', async () => {
    const fixture = setup({ version: 2, inlineFragments: true });
    fixture.put('/index.md', '+-----------------+\n| Fragment        |\n+=================+\n| /fragments/card |\n+-----------------+\n');
    fixture.put('/fragments/card.md', '# First\n\n| Cards |\n| --- |\n| Card content |\n\n| Section Metadata | |\n| --- | --- |\n| Style | Highlight |\n| ID | First Section |\n\n---\n\n# Second\n\nSecond section content.\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('main').children.length, 1);
    const block = document.querySelector('main > div > .fragment[data-src="/fragments/card"]');
    const sections = [...block.children];
    assert.strictEqual(sections.length, 2);
    assert.strictEqual(sections[0].id, 'first-section');
    assert.ok(sections[0].classList.contains('highlight'));
    assert.ok(sections[0].querySelector('.cards'));
    assert.strictEqual(sections[1].querySelector('h1').textContent, 'Second');
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('uses the first link of a standalone fragment block', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Card](/fragments/card) |\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('main > div > .fragment[data-src="/fragments/card"] > div > h1#card'));
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
  });

  for (const path of [
    '/fragments/card?test=1',
    '/fragments/card#inline',
  ]) {
    it(`ignores the query and hash of a fragment-block path: ${path}`, async () => {
      const fixture = setup({ inlineFragments: true });
      fixture.put('/index.md', `| Fragment |\n| --- |\n| [Card](${path}) |\n`);
      const { document } = await run(fixture);
      assert.ok(document.querySelector('.fragment[data-src="/fragments/card"] h1#card'));
      assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
      assert.strictEqual(fixture.loads.length, 2);
    });
  }

  it('keeps the host section and its metadata around the fragment block', async () => {
    const fixture = setup({ version: 2, inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Card](/fragments/card) |\n\n| Section Metadata | |\n| --- | --- |\n| Style | Parent Style |\n| ID | Parent ID |\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('main > div#parent-id.parent-style > .fragment[data-src="/fragments/card"] > div > h1#card'));
  });

  it('inlines shared-section fragment blocks while preserving surrounding content', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Before\n\n| Fragment |\n| --- |\n| [Card](/fragments/card) |\n\nAfter.\n');
    const { document, res } = await run(fixture);
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.ok(document.querySelector('h1#card'));
    assert.ok(document.querySelector('h1#before'));
    assert.strictEqual(document.querySelector('main p').textContent, 'After.');
    assert.strictEqual(document.querySelectorAll('main > div').length, 1);
    assert.strictEqual(fixture.loads.length, 2);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('inlines multiple fragment blocks sharing a section with one dependency load', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [One](/fragments/card) |\n\n| Fragment |\n| --- |\n| [Two](/fragments/card) |\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(document.querySelectorAll('main > div > .fragment[data-src] > div > h1#card').length, 2);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('keeps dependency results aligned with replacements after an invalid header and repeated fragments', async () => {
    const fixture = setup({
      inlineNav: true, inlineFooter: true, inlineFragments: true,
    }, {
      config: {
        metadata: { live: { data: { '/': [{ key: 'nav', value: 'https://other.example/nav' }] } } },
      },
    });
    fixture.put('/index.md', `${fragmentBlock()}\n\n${fragmentBlock()}`);
    const { res, document } = await run(fixture);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(document.querySelector('header').children.length, 0);
    assert.match(document.querySelector('header').getAttribute('data-error'), /expected a root-relative content path/);
    assert.strictEqual(document.querySelector('footer h1').textContent, 'Footer');
    assert.strictEqual(document.querySelectorAll('main h1#card').length, 2);
    assert.strictEqual(document.querySelector('main .fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 3);
    assert.strictEqual(fixture.warnings.length, 1);
  });

  it('inlines a repeated dependency in separate sections while loading it only once', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [One](/fragments/card) |\n\n---\n\n| Fragment |\n| --- |\n| [Two](/fragments/card) |\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelectorAll('main > div > .fragment[data-src] > div > h1#card').length, 2);
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('preserves the whole standalone fragment block when the dependency fails', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Missing](/missing) |\n');
    const { document, res } = await run(fixture);
    assert.ok(document.querySelector('main > div > .fragment:not([data-src]) a[href="/missing"]'));
    assert.strictEqual(document.querySelectorAll('main > div').length, 1);
    assert.match(document.querySelector('.fragment:not([data-src])').getAttribute('data-error'), /failed to inline \/missing:/);
    assert.strictEqual(document.querySelector('main > div').hasAttribute('data-error'), false);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('preserves a shared section and its fragment block when the dependency fails', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', `# Before\n\n${fragmentBlock('/missing')}\nAfter.\n`);
    const { document, res } = await run(fixture);
    assert.ok(document.querySelector('main > div > h1#before'));
    assert.ok(document.querySelector('main > div > .fragment:not([data-src]) a[href="/missing"]'));
    assert.strictEqual(document.querySelector('main p').textContent, 'After.');
    assert.strictEqual(document.querySelectorAll('main > div').length, 1);
    assert.match(document.querySelector('.fragment:not([data-src])').getAttribute('data-error'), /failed to inline \/missing:/);
    assert.strictEqual(document.querySelector('main > div').hasAttribute('data-error'), false);
    assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('leaves fragment blocks introduced by an inlined document for the client', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Card](/fragments/card) |\n');
    fixture.put('/fragments/card.md', '| Fragment |\n| --- |\n| [Nested](/nested) |\n');
    fixture.put('/nested.md', '# Nested\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('main h1#nested'), null);
    assert.ok(document.querySelector('.fragment:not([data-src]) a[href="/nested"]'));
    assert.strictEqual(document.querySelector('[data-error]'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('leaves generic fragment links introduced by an inlined document unchanged', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', fragmentBlock());
    fixture.put('/fragments/card.md', `# Card\n\n${fragmentLink('/fragments/nested')}\n`);
    fixture.put('/fragments/nested.md', '# Nested\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelector('main h1#nested'), null);
    assert.ok(document.querySelector('p > a[href="/fragments/nested"]'));
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  describe('Inlined dependencies', () => {
    for (const maxFragments of ['invalid', Number.MAX_SAFE_INTEGER + 1]) {
      it(`uses the default occurrence limit for malformed value ${maxFragments}`, async () => {
        const fixture = setup({ inlineFragments: true }, {
          config: { limits: { rendering: { maxFragments } } },
        });
        fixture.put('/index.md', Array(11).fill(fragmentBlock()).join('\n\n---\n\n'));
        const { document } = await run(fixture);
        assert.strictEqual(document.querySelectorAll('main h1#card').length, 10);
        assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, 1);
      });
    }

    it('counts only parent-page occurrences when dependencies contain fragments', async () => {
      const fixture = setup({ inlineFragments: true }, {
        config: { limits: { rendering: { maxFragments: 2 } } },
      });
      fixture.put('/index.md', `${fragmentBlock()}\n\n---\n\n${fragmentBlock('/fragments/other')}`);
      fixture.put('/fragments/card.md', `# Card\n\n${fragmentBlock('/fragments/nested')}`);
      fixture.put('/fragments/other.md', `# Other\n\n${fragmentBlock('/fragments/nested')}`);
      fixture.put('/fragments/nested.md', '# Nested\n');
      const { document } = await run(fixture);
      assert.deepStrictEqual([...document.querySelectorAll('main h1')].map((node) => node.textContent), ['Card', 'Other']);
      assert.strictEqual(document.querySelectorAll('.fragment:not([data-src]) a[href="/fragments/nested"]').length, 2);
      assert.strictEqual(fixture.loads.length, 3);
    });

    it('inlines a dependency only where it is referenced on the parent page', async () => {
      const fixture = setup({ inlineFragments: true });
      fixture.put('/index.md', `${fragmentBlock()}\n\n---\n\n${fragmentBlock('/fragments/wrapper')}`);
      fixture.put('/fragments/card.md', `# Card\n\n---\n\n${fragmentBlock('/fragments/tail')}`);
      fixture.put('/fragments/wrapper.md', `# Wrapper\n\n---\n\n${fragmentBlock()}`);
      fixture.put('/fragments/tail.md', '# Tail\n');
      const { document } = await run(fixture);
      assert.deepStrictEqual([...document.querySelectorAll('main h1')].map((node) => node.textContent), ['Card', 'Wrapper']);
      assert.deepStrictEqual([...document.querySelectorAll('.fragment:not([data-src]) a')].map((node) => node.getAttribute('href')), ['/fragments/tail', '/fragments/card']);
      assert.strictEqual(fixture.loads.length, 3);
    });

    it('leaves nested fragments client-rendered in header, footer, and main content', async () => {
      const fixture = setup({
        inlineNav: true, inlineFooter: true, inlineFragments: true,
      }, {
        config: {
          metadata: {
            live: { data: { '/': [{ key: 'nav', value: '/fragments/card' }, { key: 'footer', value: '/fragments/card' }] } },
          },
        },
      });
      fixture.put('/fragments/card.md', `# Card\n\n---\n\n${fragmentBlock('/fragments/nested')}`);
      fixture.put('/fragments/nested.md', '# Nested\n');
      const { document } = await run(fixture);
      for (const tag of ['header', 'footer', 'main']) {
        assert.strictEqual(document.querySelector(`${tag} h1#nested`), null);
        assert.ok(document.querySelector(`${tag} .fragment:not([data-src]) a[href="/fragments/nested"]`));
      }
      assert.strictEqual(fixture.loads.length, 2);
    });

    it('does not include dates or keys from fragments inside inlined content', async () => {
      const fixture = setup({ inlineFragments: true }, {
        config: {
          headers: {
            '/': [{ key: 'cache-control', value: 'public, max-age=600' }],
            '/fragments/nested': [{ key: 'cache-control', value: 'private' }],
          },
        },
      });
      const latest = 'Thu, 26 Nov 2026 12:00:00 GMT';
      fixture.put('/fragments/card.md', `# Card\n\n---\n\n${fragmentBlock('/fragments/nested')}`, { 'last-modified': NEWER });
      fixture.put('/fragments/nested.md', '# Nested\n', { 'last-modified': latest });
      const { document, res } = await run(fixture);
      assert.strictEqual(document.querySelector('title').textContent, 'Parent');
      assert.strictEqual(res.headers.get('last-modified'), NEWER);
      assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=600');
      const key = await computeContentPathKey({ contentBusId: 'content-id', info: { path: '/fragments/nested' } });
      assert.ok(!res.headers.get('x-surrogate-key').split(' ').includes(key));
      assert.strictEqual(document.querySelector('h1#nested'), null);
      assert.ok(document.querySelector('.fragment:not([data-src]) a[href="/fragments/nested"]'));
      assert.strictEqual(fixture.loads.length, 2);
    });

    it('does not load or annotate missing fragments inside repeated dependencies', async () => {
      const fixture = setup({ inlineFragments: true });
      fixture.put('/index.md', `${fragmentBlock()}\n\n---\n\n${fragmentBlock()}`);
      fixture.put('/fragments/card.md', `# Card\n\n---\n\n${fragmentBlock('/fragments/missing')}`);
      const { document, res } = await run(fixture);
      assert.strictEqual(document.querySelectorAll('h1#card').length, 2);
      const blocks = [...document.querySelectorAll('.fragment:not([data-src])')];
      assert.strictEqual(blocks.length, 2);
      assert.ok(blocks.every((block) => !block.hasAttribute('data-error')));
      assert.strictEqual(fixture.warnings.length, 0);
      assert.strictEqual(fixture.loads.length, 2);
      assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
    });
  });

  it('does not expand external or protocol-relative links', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Parent\n\n[External](https://other.example/fragments/card#inline)\n\n[Protocol](//other.example/card#inline)\n');
    const { document } = await run(fixture);
    assert.strictEqual(document.querySelectorAll('a').length, 2);
    assert.strictEqual(fixture.loads.length, 1);
  });

  for (const path of ['https://other.example/fragments/card', '//other.example/fragments/card', 'relative/card']) {
    it(`retains a fragment block with a non-root-relative path: ${path}`, async () => {
      const fixture = setup({ inlineFragments: true });
      fixture.put('/index.md', fragmentBlock(path));
      const { document, res } = await run(fixture);
      assert.strictEqual(document.querySelector('.fragment:not([data-src]) a').getAttribute('href'), path);
      assert.strictEqual(fixture.loads.length, 1);
      assert.strictEqual(res.headers.get('x-warning'), undefined);
    });
  }

  it('inlines fragment blocks nested inside another block and counts them toward the limit', async () => {
    const fixture = setup({ inlineFragments: true }, {
      config: { limits: { rendering: { maxFragments: 1 } } },
    });
    fixture.put('/index.md', '# Parent\n');
    fixture.put('/fragments/card.md', '# Card\n\n---\n\nSecond\n');
    const { res } = await run(fixture);
    // Markdown table conversion does not create nested blocks; test the rendered HAST directly.
    const nested = h('div.fragment', [
      h('div', [h('div', [h('a', { href: '/fragments/card' }, '/fragments/card')])]),
    ]);
    const cell = h('div', [nested]);
    const columns = h('div.columns', [h('div', [cell])]);
    const sibling = h('div.fragment', [
      h('div', [h('div', [h('a', { href: '/fragments/card' }, '/fragments/card')])]),
    ]);
    const section = h('div', [columns, sibling]);
    res.document = { type: 'root', children: [h('main', [section])] };
    await inlineResources(fixture.state, fixture.req, res, htmlPipe);
    assert.deepStrictEqual(cell.children, [nested]);
    assert.strictEqual(nested.properties.dataSrc, '/fragments/card');
    assert.deepStrictEqual(nested.children.filter((node) => node.type === 'element')
      .map((sec) => sec.children.find((node) => node.type === 'element').tagName), ['h1', 'p']);
    assert.ok(section.children.includes(sibling));
    assert.strictEqual(sibling.properties.dataSrc, undefined);
    assert.strictEqual(fixture.loads.length, 2);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('preserves relative links and rebases fragment media URLs to the fragment location', async () => {
    const fixture = setup({ inlineFragments: true }, { path: '/blog/post' });
    fixture.put('/blog/post.md', '# Parent\n\n---\n\n| Fragment |\n| --- |\n| [/fragments/card](/fragments/card) |\n');
    fixture.put('/fragments/card.md', '# Card\n\n[Details](details)\n\n![Image](./media_image.png)\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('a[href="details"]'));
    assert.ok(document.querySelector('picture img').getAttribute('src').startsWith('/fragments/media_image.png?'));
    assert.ok([...document.querySelectorAll('picture source')]
      .every((source) => source.getAttribute('srcset').startsWith('/fragments/media_image.png?')));
  });

  it('preserves metadata and relative media URLs when inlining a directory fragment', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', fragmentBlock('/fragments/'));
    fixture.put('/fragments/index.md', '# Directory\n\n![Image](./media_image.png)\n\n| Section Metadata | |\n| --- | --- |\n| Style | Highlight |\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('main > div > .fragment[data-src="/fragments/"] > div.highlight > h1#directory'));
    assert.ok(document.querySelector('img').getAttribute('src').startsWith('/fragments/media_image.png?'));
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('rebases fragment media URLs to a root-relative path regardless of the forwarded page host', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Card](/fragments/card) |\n');
    fixture.put('/fragments/card.md', '![Image](./media_image.png)\n');
    fixture.req.url = new URL('http://localhost:3000/');
    fixture.req.headers.set('x-forwarded-host', 'www.example.com');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('img').getAttribute('src').startsWith('/fragments/media_image.png?'));
  });

  it('rebases media in both copies when the same document is inlined as header and fragment', async () => {
    const fixture = setup({ inlineNav: true, inlineFragments: true });
    fixture.put('/index.md', '| Fragment |\n| --- |\n| [Nav](/nav) |\n');
    fixture.put('/nav.md', '![Image](./media_image.png)\n');
    const { document } = await run(fixture);
    assert.ok(document.querySelector('header img[src^="/media_image.png"]'));
    assert.ok(document.querySelector('main img[src^="/media_image.png"]'));
    assert.strictEqual(document.querySelectorAll('img[src^="./media_"]').length, 0);
    assert.strictEqual(fixture.loads.length, 2);
  });

  it('keeps header and footer media URLs relative to their source on every page', async () => {
    const fixture = setup({ inlineNav: true, inlineFooter: true }, {
      path: '/blog/post',
      config: {
        metadata: {
          live: { data: { '/**': [{ key: 'nav', value: '/nav' }, { key: 'footer', value: '/footer/' }] } },
        },
      },
    });
    fixture.put('/blog/post.md', '# Post\n\n![Page](./media_page.png)\n');
    fixture.put('/nav.md', '![Logo](./media_logo.png#width=100)\n\n![External](https://example.com/logo.png)\n');
    fixture.put('/footer/index.md', '![Badge](./media_badge.png)\n');
    const { document } = await run(fixture);
    for (const [scope, src] of [
      ['header', '/media_logo.png'],
      ['footer', '/footer/media_badge.png'],
      ['main', './media_page.png'],
    ]) {
      const picture = document.querySelector(`${scope} picture`);
      assert.ok(picture.querySelector('img').getAttribute('src').startsWith(`${src}?`), scope);
      assert.ok([...picture.querySelectorAll('source')]
        .every((source) => source.getAttribute('srcset').startsWith(`${src}?`)), scope);
    }
    assert.strictEqual(document.querySelector('header img[alt="External"]').getAttribute('src'), 'https://example.com/logo.png');
  });

  it('uses preview content and preview dependency keys', async () => {
    const fixture = setup({ inlineNav: true }, { partition: 'preview' });
    const { res, document } = await run(fixture);
    assert.ok(document.querySelector('header h1'));
    const hash = await computeContentPathKey({
      contentBusId: 'content-id', info: { path: '/nav' },
    });
    assert.ok(res.headers.get('x-surrogate-key').split(' ').includes(`p_${hash}`));
    assert.ok(fixture.loads.every((load) => load.includes('/preview/')));
  });

  for (const [name, target] of [['content-bus', '/fragments/card'], ['code-bus', '/raw.html']]) {
    it(`does not inline a ${name} folder-mapped dependency`, async () => {
      const fixture = setup({ inlineNav: true, inlineFragments: true }, {
        config: {
          folders: { '/virtual': target },
          metadata: { live: { data: { '/': [{ key: 'nav', value: '/virtual' }] } } },
        },
      });
      fixture.put('/index.md', fragmentBlock('/virtual'));
      fixture.s3Loader.reply('helix-code-bus', 'owner/repo/main/raw.html', {
        status: 200,
        body: '<main><div><h1>Code content</h1></div></main>',
        headers: new Map([['last-modified', NEWER]]),
      });
      const { res, document } = await run(fixture);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(document.querySelector('header').children.length, 0);
      assert.match(document.querySelector('header').getAttribute('data-error'), /folder-mapped resources are not supported/);
      const block = document.querySelector('main .fragment:not([data-src])');
      assert.ok(block.querySelector('a[href="/virtual"]'));
      assert.match(block.getAttribute('data-error'), /folder-mapped resources are not supported/);
      assert.ok(!res.body.includes('Code content'));
      assert.strictEqual(document.querySelector('h1#card'), null);
      assert.strictEqual(res.headers.get('last-modified'), DATE);
      assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
    });
  }

  it('includes dependency-specific metadata last-modified without changing the parent title', async () => {
    const fixture = setup({ inlineNav: true }, {
      config: {
        metadata: {
          live: {
            data: {
              '/': [{ key: 'nav', value: '/nav' }],
              '/nav': [
                { key: 'title', value: 'Dependency title' },
                { key: 'last-modified', value: NEWER },
              ],
            },
          },
        },
      },
    });
    const { res, document } = await run(fixture);
    assert.strictEqual(res.headers.get('last-modified'), NEWER);
    assert.strictEqual(document.querySelector('title').textContent, 'Parent');
  });

  for (const directive of ['private', 'no-cache', 'no-store']) {
    it(`does not propagate a ${directive} dependency cache directive to the parent response`, async () => {
      const fixture = setup({ inlineNav: true }, {
        config: {
          headers: {
            '/': [{ key: 'cache-control', value: 'public, max-age=600' }],
            '/nav': [{ key: 'cache-control', value: directive }],
          },
        },
      });
      const { res, document } = await run(fixture);
      assert.ok(document.querySelector('header h1'));
      assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=600');
      assert.strictEqual(res.headers.get('x-warning'), undefined);
    });
  }

  for (const [name, response] of [
    ['missing', { status: 404, body: '', headers: new Map() }],
    ['unavailable', { status: 503, body: '', headers: new Map() }],
    ['redirected', {
      status: 200, body: '', headers: new Map([['x-amz-meta-redirect-location', '/elsewhere']]),
    }],
    ['network error', new Error('connection lost')],
    ['parse error', { status: 200, body: 42, headers: new Map() }],
  ]) {
    it(`preserves original content and cache headers for a ${name} dependency`, async () => {
      const fixture = setup({ inlineNav: true, inlineFragments: true }, {
        config: {
          headers: {
            '/': [
              { key: 'cache-control', value: 'public, max-age=600' },
              { key: 'surrogate-control', value: 'max-age=600' },
              { key: 'cdn-cache-control', value: 'max-age=600' },
              { key: 'cloudflare-cdn-cache-control', value: 'max-age=600' },
              { key: 'edge-control', value: 'max-age=600' },
              { key: 'expires', value: NEWER },
            ],
          },
        },
      });
      fixture.put('/index.md', fragmentBlock('/broken'));
      fixture.s3Loader.reply('helix-content-bus', 'content-id/live/broken.md', response);
      const { res, document } = await run(fixture);
      assert.strictEqual(res.status, 200);
      assert.ok(document.querySelector('header h1'));
      assert.ok(document.querySelector('a[href="/broken"]'));
      assert.match(document.querySelector('.fragment:not([data-src])').getAttribute('data-error'), /failed to inline \/broken:/);
      assert.strictEqual(res.headers.get('x-warning'), undefined);
      assert.strictEqual(res.headers.get('x-inline-error'), undefined);
      assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=600');
      assert.strictEqual(res.headers.get('surrogate-control'), 'max-age=600');
      assert.strictEqual(res.headers.get('cdn-cache-control'), 'max-age=600');
      assert.strictEqual(res.headers.get('cloudflare-cdn-cache-control'), 'max-age=600');
      assert.strictEqual(res.headers.get('edge-control'), 'max-age=600');
      assert.strictEqual(res.headers.get('expires'), NEWER);
      assert.ok(fixture.warnings.some((warning) => warning.includes('failed to inline')));
    });
  }

  it('annotates every failed resource element while loading and logging a shared dependency once', async () => {
    const path = '/fragments/missing';
    const fixture = setup({
      inlineNav: true, inlineFooter: true, inlineFragments: true,
    }, {
      config: {
        metadata: { live: { data: { '/': [{ key: 'nav', value: path }, { key: 'footer', value: path }] } } },
      },
    });
    fixture.put('/index.md', `# Parent\n\n${fragmentBlock(path)}\n\n---\n\n${fragmentLink(path)}`);
    const { res, document } = await run(fixture);
    const nodes = document.querySelectorAll('header, footer, .fragment:not([data-src])');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(nodes.length, 4);
    for (const node of nodes) {
      assert.strictEqual(node.getAttribute('data-error'), fixture.warnings[0]);
    }
    assert.match(fixture.warnings[0], /failed to inline \/fragments\/missing:/);
    assert.strictEqual(fixture.warnings.length, 1);
    assert.strictEqual(fixture.loads.filter((load) => load.endsWith(`${path}.md`)).length, 1);
    assert.strictEqual(document.querySelector('main > div[data-error]'), null);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
    assert.strictEqual(res.headers.get('x-inline-error'), undefined);
    assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('persists the full diagnostic in an HTML-safe data-error attribute', async () => {
    const fixture = setup({ inlineFragments: true });
    const message = 'bad "value" <script>alert(1)</script> & invalid \u00e9';
    fixture.put('/index.md', fragmentBlock('/broken'));
    fixture.s3Loader.reply('helix-content-bus', 'content-id/live/broken.md', new Error(message));
    const { res, document } = await run(fixture);
    const error = document.querySelector('.fragment:not([data-src])').getAttribute('data-error');
    assert.strictEqual(res.status, 200);
    assert.ok(error.includes(message));
    assert.strictEqual(error, fixture.warnings[0]);
    assert.strictEqual(document.querySelector('script'), null);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('reports the status when a failed dependency has no error message', async () => {
    const fixture = setup({ inlineNav: true });
    const { res } = await run(fixture);
    const header = h('header');
    res.document = { type: 'root', children: [h('body', [header, h('main')])] };
    await inlineResources(fixture.state, fixture.req, res, async () => ({ status: 503 }));
    assert.strictEqual(res.status, 200);
    assert.strictEqual(header.children.length, 0);
    assert.strictEqual(header.properties.dataError, 'failed to inline /nav: unexpected response: 503');
    assert.deepStrictEqual(fixture.warnings, ['failed to inline /nav: unexpected response: 503']);
  });

  it('isolates a thrown dependency error while retaining the block and inlining successful siblings', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', '# Parent\n');
    const { res } = await run(fixture);
    const broken = h('div.fragment', [
      h('div', [h('div', [h('a', { href: '/broken' }, '/broken')])]),
    ]);
    const working = h('div.fragment', [
      h('div', [h('div', [h('a', { href: '/fragments/card' }, '/fragments/card')])]),
    ]);
    const section = h('div', [broken, working]);
    res.document = { type: 'root', children: [h('main', [section])] };
    await inlineResources(fixture.state, fixture.req, res, async (child, request) => {
      if (child.info.path === '/broken') {
        throw new Error('failed to parse resource');
      }
      return htmlPipe(child, request);
    });
    assert.strictEqual(res.status, 200);
    assert.ok(section.children.includes(broken));
    assert.strictEqual(broken.children[0].children[0].children[0].properties.href, '/broken');
    assert.strictEqual(working.properties.dataSrc, '/fragments/card');
    assert.ok(select('h1#card', working));
    assert.strictEqual(fixture.loads.length, 2);
    assert.deepStrictEqual(fixture.warnings, ['failed to inline /broken: failed to parse resource']);
    assert.strictEqual(broken.properties.dataError, 'failed to inline /broken: failed to parse resource');
    assert.strictEqual(res.headers.get('x-warning'), undefined);
    assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('rejects external header locations without making an external fetch', async () => {
    const fixture = setup({ inlineNav: true }, {
      config: { metadata: { live: { data: { '/': [{ key: 'nav', value: 'https://other.example/nav' }] } } } },
    });
    const { res, document } = await run(fixture);
    assert.strictEqual(document.querySelector('header').children.length, 0);
    assert.strictEqual(fixture.loads.length, 1);
    assert.match(document.querySelector('header').getAttribute('data-error'), /expected a root-relative content path/);
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  it('preserves an empty header and reports a failed header dependency', async () => {
    const fixture = setup({ inlineNav: true });
    fixture.s3Loader.reply('helix-content-bus', 'content-id/live/nav.md', {
      status: 404, body: '', headers: new Map(),
    });
    const { res, document } = await run(fixture);
    assert.strictEqual(document.querySelector('header').children.length, 0);
    assert.strictEqual(document.querySelector('header').hasAttribute('data-src'), false);
    assert.match(document.querySelector('header').getAttribute('data-error'), /failed to inline \/nav:/);
    assert.notStrictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('reports malformed paths without failing the parent page', async () => {
    const fixture = setup({ inlineFragments: true });
    fixture.put('/index.md', fragmentBlock('/content//card'));
    const { res, document } = await run(fixture);
    assert.strictEqual(res.status, 200);
    assert.ok(document.querySelector('a'));
    assert.match(document.querySelector('.fragment:not([data-src])').getAttribute('data-error'), /invalid content path/);
    assert.strictEqual(fixture.loads.length, 1);
  });

  it('does not inline on an unsuccessful parent response', async () => {
    const fixture = setup({ inlineNav: true }, { path: '/missing' });
    const { res } = await run(fixture);
    assert.strictEqual(res.status, 404);
    assert.ok(!fixture.loads.some((load) => load.endsWith('/nav.md')));
    assert.strictEqual(res.headers.get('x-warning'), undefined);
  });

  for (const path of ['/', '/index.plain.html', '/index.md', '/raw.html']) {
    it(`leaves ${path} unchanged when inlining cannot apply`, async () => {
      const fixture = setup({
        inlineNav: true, inlineFooter: true, inlineFragments: true,
      }, { path, method: path === '/' ? 'HEAD' : 'GET' });
      fixture.s3Loader.reply('helix-code-bus', 'owner/repo/main/raw.html', {
        status: 200,
        body: '<header></header><a href="/nav#inline">Nav</a>',
        headers: new Map([['last-modified', DATE]]),
      });
      const { res } = await run(fixture);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(fixture.loads.length, 1);
      assert.strictEqual(res.headers.get('x-warning'), undefined);
    });
  }

  it('accepts string feature flags without treating "false" as enabled', async () => {
    const fixture = setup({
      inlineNav: 'true', inlineFooter: 'false', inlineFragments: 'true',
    });
    const { document } = await run(fixture);
    assert.ok(document.querySelector('header h1'));
    assert.strictEqual(document.querySelector('footer h1'), null);
    assert.ok(document.querySelector('main h1#card'));
    assert.strictEqual(document.querySelector('.fragment:not([data-src])'), null);
    assert.deepStrictEqual(fixture.warnings, []);
  });

  for (const rendering of [
    { inlineNav: 'yes' },
    { inlineFooter: 1 },
    { inlineFragments: 'TRUE' },
    { inlineFragments: null },
    { inlineFragments: [] },
    { inlineFragments: 1 },
    { inlineFragments: {} },
    { inlineFragments: { paths: ['/fragments/'] } },
  ]) {
    it(`ignores a non-true flag without disabling other inlining: ${JSON.stringify(rendering)}`, async () => {
      const fixture = setup({
        inlineNav: true, inlineFooter: true, inlineFragments: true, ...rendering,
      });
      const { res, document } = await run(fixture);
      const [name] = Object.keys(rendering);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('x-error'), undefined);
      assert.strictEqual(document.querySelectorAll('header h1').length, name === 'inlineNav' ? 0 : 1);
      assert.strictEqual(document.querySelectorAll('footer h1').length, name === 'inlineFooter' ? 0 : 1);
      assert.strictEqual(document.querySelectorAll('h1#card').length, name === 'inlineFragments' ? 0 : 1);
      assert.strictEqual(document.querySelectorAll('.fragment:not([data-src])').length, name === 'inlineFragments' ? 1 : 0);
      assert.strictEqual(fixture.loads.length, 3);
      assert.deepStrictEqual(fixture.warnings, []);
    });
  }
});
