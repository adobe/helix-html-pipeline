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
import rehypeParse from 'rehype-parse';
import { unified } from 'unified';
import { map } from 'unist-util-map';
import { CONTINUE, SKIP, visitParents } from 'unist-util-visit-parents';
import { PipelineState } from '../PipelineState.js';
import { PipelineRequest } from '../PipelineRequest.js';
import { recordLastModified } from '../utils/last-modified.js';
import { getPathInfo } from '../utils/path.js';
import { isSectionMetadataEnabled } from './extract-section-metadata.js';

function isRootRelative(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//');
}

function getDependency(path, base) {
  if (!isRootRelative(path) || path.includes('\\')) {
    return { error: 'expected a root-relative content path' };
  }
  const url = new URL(path, base);
  url.hash = '';
  url.search = '';
  const contentPath = url.pathname.replace(/\/index$/, '/');
  if (url.pathname.endsWith('/')) {
    url.pathname += 'index';
  }
  url.pathname += '.plain.html';
  if (!getPathInfo(url.pathname)) {
    return { error: 'invalid content path' };
  }
  return { url, contentPath };
}

function shouldInlineFragmentLink(path) {
  return isRootRelative(path) && path.split(/[?#]/)[0].includes('/fragments/');
}

/**
 * Inlines already-rendered content without changing the parent page's metadata.
 * Dependencies are rendered without automatic inlining, then inlined up to the configured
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
  const inlineFragments = String(config.inlineFragments) === 'true'
    && isSectionMetadataEnabled(state.config);
  const limits = { maxFragments: 10, maxFragmentLevels: 2 };
  if (inlineFragments) {
    for (const name of Object.keys(limits)) {
      const value = state.config.limits?.rendering?.[name];
      if (value !== undefined) {
        if (Number.isSafeInteger(value) && value > 0) {
          limits[name] = value;
        } else {
          state.log.debug(`invalid limits.rendering.${name} value: ${value}. using default: ${limits[name]}`);
        }
      }
    }
  }

  const dependencies = new Map();
  const keys = [];
  let fragmentCount = 0;
  const fail = (path, message) => {
    const error = `failed to inline ${path}: ${message}`;
    state.log.warn(error);
    return error;
  };

  const loadDependency = async ({ url, contentPath }, path) => {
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
    child.info.path = contentPath;
    try {
      const response = await renderDependency(child, new PipelineRequest(url, {
        headers: req.headers,
      }));
      if (response.status !== 200) {
        return { error: fail(path, response.error || `unexpected response: ${response.status}`) };
      }
      let { document } = response;
      if (!document && child.content.sourceBus === 'code'
        && response.headers.get('content-type')?.includes('text/html')) {
        document = unified().use(rehypeParse, { fragment: true }).parse(response.body);
      }
      if (!document) {
        return { error: fail(path, 'missing HTML document') };
      }
      response.headers.get('x-surrogate-key')?.split(' ').filter(Boolean)
        .forEach((key) => keys.push(key));
      recordLastModified(state, res, `inline:${url.pathname}`, response.headers.get('last-modified'));
      // Folder mapping can render a full page or code-bus HTML rather than plain content.
      return {
        document: child.info.selector === 'plain'
          ? document
          : { type: 'root', children: (select('main', document) || document).children },
      };
    } catch (e) {
      return { error: fail(path, e.message) };
    }
  };

  const inlineDocument = async (main, level) => {
    const replacements = [];
    const addReplacement = (replacement) => {
      const dependency = getDependency(replacement.path, req.url);
      if (dependency.error) {
        replacement.errorNode.properties.dataError = fail(replacement.path, dependency.error);
        return;
      }
      replacements.push({ ...replacement, dependency });
    };
    if (level === 0) {
      for (const [enabled, tag, name] of [
        [config.inlineHeader, 'header', 'nav'],
        [config.inlineFooter, 'footer', 'footer'],
      ]) {
        const path = state.content.meta.page[name] ?? `/${name}`;
        if (String(enabled) === 'true' && path) {
          const node = select(`body > ${tag}`, res.document);
          if (node && node.children.length === 0) {
            addReplacement({ path, node, errorNode: node });
          }
        }
      }
    }
    if (inlineFragments) {
      const levelLimited = level >= limits.maxFragmentLevels;
      if (levelLimited) {
        state.log.debug(`fragment inline level limit ${limits.maxFragmentLevels} reached; blocks left for client-side rendering`);
      }
      visitParents(main, 'element', (node, parents) => {
        const parent = parents[parents.length - 1];
        const inSection = parents[parents.length - 2] === main;
        let block = node;
        if (inSection) {
          const children = node.tagName === 'p'
            ? node.children.filter((child) => child.type !== 'text' || child.value.trim())
            : [node];
          if (children.length === 1 && children[0].tagName === 'a'
          && shouldInlineFragmentLink(children[0].properties.href)) {
            block = h('div.fragment', [h('div', [h('div', [children[0]])])]);
            parent.children[parent.children.indexOf(node)] = block;
          }
        }
        if (block.tagName === 'div' && block.properties.className?.includes('fragment')) {
          if (!inSection) {
            state.log.debug('nested fragment block left for client-side rendering');
            return SKIP;
          }
          // Keep normalizing generic links above, even when further inlining is limited.
          if (levelLimited) {
            return SKIP;
          }
          if (fragmentCount >= limits.maxFragments) {
            state.log.debug(`fragment inline limit ${limits.maxFragments} reached; block left for client-side rendering`);
            return SKIP;
          }
          const link = select('a', block);
          const path = link ? link.properties.href : toString(block).trim();
          if (!isRootRelative(path)) {
            return SKIP;
          }
          // Queries and hashes alter the client's literal .plain.html request.
          if (/[?#]/.test(path)) {
            state.log.debug('fragment block path left unchanged to preserve client-side loading');
          } else {
            // A shared section contains other elements beside this fragment block.
            const shared = parent.children.filter((child) => child.type === 'element').length !== 1;
            addReplacement({
              path,
              node: shared ? block : parent,
              parent: shared ? parent : main,
              errorNode: block,
              fragment: true,
              shared,
            });
            fragmentCount += 1;
          }
          // Never replace a link inside a retained fragment block.
          return SKIP;
        }
        return CONTINUE;
      });
    }
    await Promise.all(replacements.map(async (replacement) => {
      const { dependency, path } = replacement;
      const key = dependency.url.href;
      if (!dependencies.has(key)) {
        dependencies.set(key, loadDependency(dependency, path));
      }
      Object.assign(replacement, await dependencies.get(key));
    }));

    for (const {
      node, parent, fragment, shared, errorNode, document, error,
    } of replacements) {
      if (error) {
        errorNode.properties.dataError = error;
      } else if (document) {
        // map copies descendants; copy properties too so repeated references stay independent.
        const copy = map(document, (child) => ({
          ...child,
          ...(child.properties ? { properties: { ...child.properties } } : {}),
        }));
        const { children } = copy;
        if (fragment) {
          // Inline in order so nested references consume the shared budget deterministically.
          // eslint-disable-next-line no-await-in-loop
          await inlineDocument(copy, level + 1);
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
  if (keys.length) {
    res.headers.set('x-surrogate-key', keys.join(' '));
  }
}
