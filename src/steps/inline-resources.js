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
import { h } from 'hastscript';
import { select } from 'hast-util-select';
import { toString } from 'hast-util-to-string';
import { map } from 'unist-util-map';
import { CONTINUE, SKIP, visit } from 'unist-util-visit';
import { PipelineState } from '../PipelineState.js';
import { PipelineRequest } from '../PipelineRequest.js';
import { recordLastModified } from '../utils/last-modified.js';
import { getPathInfo } from '../utils/path.js';
import { getOrigin, getXFH } from './utils.js';

function isInliningEnabled(config, log) {
  for (const name of ['inlineHeader', 'inlineFooter', 'inlineFragments']) {
    if (config[name] !== undefined && typeof config[name] !== 'boolean') {
      log.warn(`invalid features.rendering.${name} value: ${config[name]}. skipping inlining`);
      return false;
    }
  }
  return config.inlineHeader || config.inlineFooter || config.inlineFragments;
}

function isRootRelative(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//');
}

function dependencyUrl(path, base) {
  if (!isRootRelative(path) || path.includes('\\')) {
    throw new Error('expected a root-relative content path');
  }
  const url = new URL(path, base);
  url.hash = '';
  url.search = '';
  if (url.pathname.endsWith('/')) {
    url.pathname += 'index';
  }
  url.pathname += '.plain.html';
  if (!getPathInfo(url.pathname)) {
    throw new Error('invalid content path');
  }
  return url;
}

function shouldInlineFragment(path) {
  return isRootRelative(path) && path.split(/[?#]/)[0].includes('/fragments/');
}

/**
 * Composes already-rendered content without changing the parent page's metadata.
 * Dependencies are rendered without automatic inlining, then composed up to the configured
 * fragment level and occurrence limits. The renderer is injected to avoid a circular import.
 *
 * @param {PipelineState} state
 * @param {PipelineRequest} req
 * @param {PipelineResponse} res
 * @param {typeof import('../html-pipe.js').htmlPipe} renderDependency
 */
export default async function inlineResources(state, req, res, renderDependency) {
  if (req.method !== 'GET' || res.status !== 200 || state.info.selector === 'plain') {
    return;
  }
  const config = state.config.features?.rendering || {};
  if (!isInliningEnabled(config, state.log)) {
    return;
  }

  // Fragment inlining is enabled unless the site opts out with a rendering version below 2.
  const inlineFragments = config.inlineFragments
    && (config.version === undefined || config.version >= 2);
  const limits = { maxFragments: 10, maxFragmentLevels: 2 };
  if (inlineFragments) {
    for (const name of Object.keys(limits)) {
      const value = state.config.limits?.rendering?.[name];
      if (value !== undefined) {
        if (Number.isSafeInteger(value) && value > 0) {
          limits[name] = value;
        } else {
          state.log.warn(`invalid limits.rendering.${name} value: ${value}. using default: ${limits[name]}`);
        }
      }
    }
  }

  const dependencies = new Map();
  const keys = new Set();
  let fragmentCount = 0;
  let uncacheable = false;
  const fail = (path, message) => {
    const error = `failed to inline ${path}: ${message}`;
    state.log.warn(error);
    uncacheable = true;
    return error;
  };

  const inlineDocument = async (main, level) => {
    const replacements = [];
    if (level === 0) {
      for (const [enabled, tag, name] of [
        [config.inlineHeader, 'header', 'nav'],
        [config.inlineFooter, 'footer', 'footer'],
      ]) {
        const path = state.content.meta.page[name] ?? `/${name}`;
        const node = select(`body > ${tag}`, res.document);
        if (enabled && path && node && node.children.length === 0) {
          replacements.push({ path, node, errorNode: node });
        }
      }
    }
    if (inlineFragments) {
      visit(main, 'element', (node, index, parent) => {
        let block = node;
        if (main.children.includes(parent)) {
          const children = node.tagName === 'p'
            ? node.children.filter((child) => child.type !== 'text' || child.value.trim())
            : [node];
          if (children.length === 1 && children[0].tagName === 'a'
          && shouldInlineFragment(children[0].properties.href)) {
            block = h('div.fragment', [h('div', [h('div', [children[0]])])]);
            parent.children[index] = block;
          }
        }
        if (block.tagName === 'div' && block.properties.className?.includes('fragment')) {
          const link = select('a', block);
          const path = link ? link.properties.href : toString(block).trim();
          if (!isRootRelative(path)) {
            return SKIP;
          }
          if (main.children.includes(parent)) {
            const siblings = parent.children.filter((child) => child.type === 'element');
            // Queries and hashes alter the client's literal .plain.html request.
            if (/[?#]/.test(path)) {
              state.log.info('fragment block path left unchanged to preserve client-side loading');
            } else if (level >= limits.maxFragmentLevels) {
              state.log.info(`fragment inline level limit ${limits.maxFragmentLevels} reached; block left for client-side rendering`);
            } else if (fragmentCount >= limits.maxFragments) {
              state.log.info(`fragment inline limit ${limits.maxFragments} reached; block left for client-side rendering`);
            } else {
              const shared = siblings.length !== 1;
              replacements.push({
                path,
                node: shared ? block : parent,
                parent: shared ? parent : main,
                errorNode: block,
                fragment: true,
                shared,
              });
              fragmentCount += 1;
            }
          } else {
            state.log.info('nested fragment block left for client-side rendering');
          }
          // Never replace a link inside a retained fragment block.
          return SKIP;
        }
        return CONTINUE;
      });
    }
    replacements.forEach((replacement) => {
      let url;
      try {
        url = dependencyUrl(replacement.path, req.url);
      } catch (e) {
        replacement.errorNode.properties.dataError = fail(replacement.path, e.message);
        return;
      }
      replacement.key = url.href;
      if (!dependencies.has(url.href)) {
        dependencies.set(url.href, (async () => {
          const child = new PipelineState({
            ...state,
            path: url.pathname,
            // Folder mapping can replace the plain selector, so also disable child inlining.
            config: {
              ...state.config,
              features: {
                ...state.config.features,
                rendering: {
                  ...config, inlineHeader: false, inlineFooter: false, inlineFragments: false,
                },
              },
            },
            timer: undefined,
          });
          // Match metadata and folder rules against the canonical content path.
          child.info.path = url.pathname.replace(/\.plain\.html$/, '').replace(/\/index$/, '/');
          let response;
          try {
            response = await renderDependency(child, new PipelineRequest(url, {
              headers: req.headers,
            }));
          } catch (e) {
            return { error: fail(replacement.path, e.message) };
          }
          if (response.status !== 200 || !response.document
          || child.content.sourceBus !== 'content') {
            return { error: fail(replacement.path, response.error || `unexpected response: ${response.status}`) };
          }
          response.headers.get('x-surrogate-key')?.split(' ').filter(Boolean)
            .forEach((key) => keys.add(key));
          if (/\b(no-store|no-cache|private)\b/i.test(response.headers.get('cache-control') || '')) {
            uncacheable = true;
          }
          recordLastModified(state, res, `inline:${url.pathname}`, response.headers.get('last-modified'));
          return child.info.selector === 'plain'
            ? response.document
            : { type: 'root', children: select('main', response.document).children };
        })());
      }
    });
    const documents = await Promise.all(replacements.map(({ key }) => dependencies.get(key)));

    for (const [index, {
      node, parent, fragment, shared, path, errorNode,
    }] of replacements.entries()) {
      const document = documents[index];
      if (document && 'error' in document) {
        errorNode.properties.dataError = document.error;
      } else if (document) {
        const copy = map(document, (child) => ({
          ...child,
          ...(child.properties ? { properties: { ...child.properties } } : {}),
        }));
        if (fragment) {
        // Compose in order so nested references consume the shared budget deterministically.
        // eslint-disable-next-line no-await-in-loop
          await inlineDocument(copy, level + 1);
          const host = getXFH(req.headers);
          const base = new URL(path, host ? getOrigin(host) : req.url);
          visit(copy, 'element', (child) => {
            const attr = { img: 'src', source: 'srcSet' }[child.tagName];
            const value = child.properties[attr];
            if (typeof value === 'string' && value.startsWith('./media_')) {
              child.properties[attr] = new URL(value, base).href;
            }
          });
        }
        const { children } = copy;
        if (fragment) {
          // Shared fragments discard their section metadata, including client-processed blocks.
          const replacement = shared
            ? children.flatMap((section) => (section.tagName === 'div' ? section.children : []))
              .filter((child) => !child.properties?.className?.includes('section-metadata'))
            : children;
          parent.children.splice(parent.children.indexOf(node), 1, ...replacement);
        } else {
          node.children = children;
        }
      }
    }
  };

  await inlineDocument(select('main', res.document), 0);
  if (keys.size) {
    res.headers.set('x-surrogate-key', [...keys].join(' '));
  }
  if (uncacheable) {
    res.headers.set('cache-control', 'no-store');
    for (const name of [
      'surrogate-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control',
      'edge-control', 'expires',
    ]) {
      res.headers.delete(name);
    }
  }
}
