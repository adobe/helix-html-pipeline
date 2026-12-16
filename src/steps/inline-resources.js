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

/**
 * Wraps a link into a fragment block.
 * @param {object} link the link element
 * @returns {object} the fragment block
 */
function toFragmentBlock(link) {
  return h('div.fragment', [h('div', [h('div', [link])])]);
}

/**
 * Whether a link should be turned into a fragment block: its root-relative path contains
 * /fragments/, and it shows its own path as text, like the client-side fragment autoblock.
 * @param {object} node the element
 * @returns {boolean}
 */
function shouldInlineFragmentLink(node) {
  if (node.tagName !== 'a') {
    return false;
  }
  const { href } = node.properties;
  return isRootRelative(href)
    && href.split(/[?#]/)[0].includes('/fragments/')
    && toString(node).trim() === href;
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
 * Fragment blocks, the header and the footer receive every section of their dependency,
 * plus a data-src attribute with its content path. Dependencies are rendered without further
 * inlining.
 * The configured occurrence limit applies only to fragments on the parent page.
 * The renderer is injected to avoid a circular import.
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
  const renderingConfig = state.config.features?.rendering || {};
  // Inlined content must never contain raw section metadata for the client to process.
  const sectionMetadata = isSectionMetadataEnabled(state.config);
  const inlineNav = sectionMetadata && String(renderingConfig.inlineNav) === 'true';
  const inlineFooter = sectionMetadata && String(renderingConfig.inlineFooter) === 'true';
  const inlineFragments = sectionMetadata && String(renderingConfig.inlineFragments) === 'true';
  if (!inlineNav && !inlineFooter && !inlineFragments) {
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
            ...renderingConfig, inlineNav: false, inlineFooter: false, inlineFragments: false,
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
      replacement.target.properties.dataError = fail(replacement.path, dependency.error);
      return;
    }
    replacements.push({ ...replacement, dependency });
  };
  // Headers and footers don't count toward the fragment limit.
  for (const [enabled, tag, name] of [
    [inlineNav, 'header', 'nav'],
    [inlineFooter, 'footer', 'footer'],
  ]) {
    const path = state.content.meta.page[name] ?? `/${name}`;
    if (enabled && path) {
      const node = select(`body > ${tag}`, res.document);
      if (node && node.children.length === 0) {
        registerReplacement({ path, target: node });
      }
    }
  }
  if (inlineFragments) {
    // Ignore whitespace-only text so that e.g. `<p> <a/> </p>` still counts as a lone link.
    const significantChildren = (node) => node.children
      .filter((child) => child.type !== 'text' || child.value.trim());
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
          if (children.length === 1 && shouldInlineFragmentLink(children[0])) {
            [link] = children;
          }
        } else if (shouldInlineFragmentLink(node) && significantChildren(parent).length === 1) {
          // A bare link must be alone in its section or block cell.
          link = node;
        }
        if (link) {
          block = toFragmentBlock(link);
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
          state.log.debug('fragment block path is not root-relative; block left for client-side rendering');
          return SKIP;
        }
        // Queries and hashes alter the client's literal .plain.html request.
        if (/[?#]/.test(path)) {
          state.log.debug('fragment block path left unchanged to preserve client-side loading');
        } else {
          registerReplacement({ path, target: block });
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

  // Successful targets keep their element and receive all sections of the dependency.
  for (const {
    target, document, error, dependency,
  } of replacements) {
    if (error) {
      target.properties.dataError = error;
    } else {
      target.properties.dataSrc = dependency.contentPath;
      target.children = rebaseMedia(document, dependency.url).children;
    }
  }
  if (keys.size) {
    state.inlineSurrogateKeys = keys;
  }
}
