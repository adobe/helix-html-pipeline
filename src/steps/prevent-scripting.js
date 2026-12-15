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
import { CONTINUE, SKIP, visit } from 'unist-util-visit';
import { toString } from 'hast-util-to-string';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { sanitizeJsonLd } from './utils.js';

/**
 * Browsers ignore ASCII whitespace and control characters around and inside the scheme,
 * e.g. ` java\tscript:alert(1)` is still a javascript: url.
 * @param {string} url
 * @returns {boolean}
 */
function isJavascriptUrl(url) {
  // eslint-disable-next-line no-control-regex
  return /^javascript:/i.test(String(url).replace(/[\u0000-\u0020]/g, ''));
}

/**
 * Sanitizes the content hast:
 * - replaces `javascript:` urls in links with `#` and keeps the original in `data-href-quarantined`
 * - re-serializes JSON-LD scripts and encodes angle brackets
 * - removes all other scripts
 * @param {PipelineState} state
 */
export default function preventScripting(state) {
  const { content: { hast } } = state;

  visit(hast, 'element', (node, index, parent) => {
    // disable javascript: links, but keep the original url for reference
    if (node.tagName === 'a' && node.properties.href !== undefined
      && isJavascriptUrl(node.properties.href)) {
      node.properties.dataHrefQuarantined = node.properties.href;
      node.properties.href = '#';
      return CONTINUE;
    }
    if (node.tagName !== 'script') {
      return CONTINUE;
    }
    // remove all non JSON-LD scripts and continue with the next sibling at the same index
    if (String(node.properties.type).trim().toLowerCase() !== 'application/ld+json') {
      parent.children.splice(index, 1);
      return [SKIP, index];
    }
    // re-serialize JSON-LD to prevent breaking out of the script element
    let jsonLd;
    try {
      jsonLd = sanitizeJsonLd(toString(node));
    } catch (e) {
      // invalid JSON-LD is emptied and the error exposed like in the head
      jsonLd = '';
      node.properties.dataError = `error in json-ld: ${cleanupHeaderValue(e.message)}`;
    }
    node.children = [{ type: 'text', value: jsonLd }];
    return SKIP;
  });
}
