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
 * Returns a copy of the document with relative media URLs resolved against the dependency,
 * so that inlined media keep the same URL on every page and stay cacheable.
 * @param {object} document the rendered dependency
 * @param {URL} base the dependency URL
 * @returns {object} the rebased copy
 */
function rebaseMedia(document, base) {
  const rebase = (value) => {
    if (typeof value !== 'string' || !value.startsWith('./media_')) {
      return value;
    }
    const { pathname, search, hash } = new URL(value, base);
    return `${pathname}${search}${hash}`;
  };
  return map(document, (node) => {
    if (node.tagName === 'img') {
      return {
        ...node,
        properties: { ...node.properties, src: rebase(node.properties.src) },
      };
    }
    if (node.tagName === 'source') {
      return {
        ...node,
        properties: { ...node.properties, srcSet: rebase(node.properties.srcSet) },
      };
    }
    return node;
  });
}

/**
 * Inlines already-rendered content without changing the parent page's metadata.
 * Dependencies are rendered without further inlining. The configured occurrence limit applies
 * only to fragments on the parent page. The renderer is injected to avoid a circular import.
 *
 * @param {PipelineState} state
 * @param {PipelineRequest} req
 * @param {PipelineResponse} res
 * @param {typeof import('../html-pipe.js').htmlPipe} renderDependency
 */
export default async function inlineResources(state, req, res, renderDependency) {
  const renderingConfig = state.config.features?.rendering || {};
  const inlineHeader = String(renderingConfig.inlineHeader) === 'true';
  const inlineFooter = String(renderingConfig.inlineFooter) === 'true';
  const inlineFragments = String(renderingConfig.inlineFragments) === 'true'
    && isSectionMetadataEnabled(state.config);
  if (!inlineHeader && !inlineFooter && !inlineFragments) {
    return;
  }
  if (req.method !== 'GET' || res.status !== 200 || state.info.selector === 'plain') {
    return;
  }
  let maxFragments = state.config.limits?.rendering?.maxFragments ?? 10;
  if (!Number.isSafeInteger(maxFragments) || maxFragments < 0) {
    state.log.debug(`invalid limits.rendering.maxFragments value: ${maxFragments}. using default: 10`);
    maxFragments = 10;
  }

  const dependencies = new Map();
  const keys = new Set();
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
      config: {
        ...state.config,
        features: {
          ...state.config.features,
          rendering: {
            ...renderingConfig, inlineHeader: false, inlineFooter: false, inlineFragments: false,
          },
        },
      },
      timer: undefined,
    });
    // Match metadata rules against the canonical content path.
    child.info.path = contentPath;
    try {
      const response = await renderDependency(child, new PipelineRequest(url, {
        headers: req.headers,
      }));
      if (response.status !== 200) {
        return { error: fail(path, response.error || `unexpected response: ${response.status}`) };
      }
      // Folder-mapped resources (including code-bus mappings) are left to the client.
      if (child.info.unmappedPath) {
        return { error: fail(path, 'folder-mapped resources are not supported') };
      }
      response.headers.get('x-surrogate-key')?.split(/\s+/).filter(Boolean)
        .forEach((key) => keys.add(key));
      recordLastModified(state, res, `inline:${url.pathname}`, response.headers.get('last-modified'));
      return { document: response.document };
    } catch (e) {
      return { error: fail(path, e.message) };
    }
  };

  const main = select('main', res.document);
  const replacements = [];
  const registerReplacement = (replacement) => {
    const dependency = getDependency(replacement.path, req.url);
    if (dependency.error) {
      replacement.errorNode.properties.dataError = fail(replacement.path, dependency.error);
      return;
    }
    replacements.push({ ...replacement, dependency });
  };
  for (const [enabled, tag, name] of [
    [inlineHeader, 'header', 'nav'],
    [inlineFooter, 'footer', 'footer'],
  ]) {
    const path = state.content.meta.page[name] ?? `/${name}`;
    if (enabled && path) {
      const node = select(`body > ${tag}`, res.document);
      if (node && node.children.length === 0) {
        registerReplacement({ path, node, errorNode: node });
      }
    }
  }
  if (inlineFragments) {
    // Ignore whitespace-only text so that e.g. `<p> <a/> </p>` still counts as a lone link.
    const significantChildren = (node) => node.children
      .filter((child) => child.type !== 'text' || child.value.trim());
    const isFragmentLink = (node) => node?.tagName === 'a'
      && shouldInlineFragmentLink(node.properties.href);
    visitParents(main, 'element', (node, parents, index) => {
      const parent = parents.at(-1);
      const inSection = parents.at(-2) === main;
      // A cell of a section-level block: main > section > block > row > cell.
      const inCell = parents.at(-5) === main && parents.at(-3).properties.className?.length > 0;
      let block = node;
      if (inSection || inCell) {
        let link;
        if (node.tagName === 'p') {
          const children = significantChildren(node);
          if (children.length === 1 && isFragmentLink(children[0])) {
            [link] = children;
          }
        } else if (isFragmentLink(node)
          // A bare link is block-level in a section, but must be alone in a cell.
          && (inSection || significantChildren(parent).length === 1)) {
          link = node;
        }
        if (link) {
          block = h('div.fragment', [h('div', [h('div', [link])])]);
          parent.children[index] = block;
        }
      }
      if (block.tagName === 'div' && block.properties.className?.includes('fragment')) {
        if (fragmentCount >= maxFragments) {
          state.log.debug(`fragment inline limit ${maxFragments} reached; block left for client-side rendering`);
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
          // A standalone fragment block is the only element in its section and replaces it.
          // Otherwise (shared section or nested in another block), its content is flattened.
          const standalone = inSection
            && parent.children.filter((child) => child.type === 'element').length === 1;
          registerReplacement({
            path,
            node: standalone ? parent : block,
            parent: standalone ? main : parent,
            errorNode: block,
            fragment: true,
            flatten: !standalone,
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
    node, parent, fragment, flatten, errorNode, document, error, dependency,
  } of replacements) {
    if (error) {
      errorNode.properties.dataError = error;
    } else {
      const { children } = rebaseMedia(document, dependency.url);
      if (fragment) {
        // Flattening discards the fragment's section wrappers and their metadata.
        const replacement = flatten
          ? children.flatMap((section) => (section.tagName === 'div' ? section.children : []))
          : children;
        parent.children.splice(parent.children.indexOf(node), 1, ...replacement);
      } else {
        node.children = children;
      }
    }
  }
  if (keys.size) {
    state.inlineSurrogateKeys = keys;
  }
}

/**
 * Adds the surrogate keys of inlined dependencies to the response's computed keys,
 * dropping duplicates. Does nothing if nothing was inlined.
 *
 * @param {PipelineState} state
 * @param {PipelineResponse} res
 */
export function appendInlineSurrogateKeys(state, res) {
  if (!state.inlineSurrogateKeys) {
    return;
  }
  const keys = new Set(res.headers.get('x-surrogate-key').split(' '));
  state.inlineSurrogateKeys.forEach((key) => keys.add(key));
  res.headers.set('x-surrogate-key', [...keys].join(' '));
}
