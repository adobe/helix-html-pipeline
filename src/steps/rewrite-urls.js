/*
 * Copyright 2020 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { CONTINUE, visit } from 'unist-util-visit';
import { extractAssetSrc, rewriteUrl } from './utils.js';

/**
 * Rewrites all A and IMG urls
 * @param {PipelineState} state
 */
export default async function rewriteUrls(state) {
  const { content: { hast } } = state;

  const els = {
    a: 'href',
    img: 'src',
  };

  visit(hast, (node) => {
    if (node.type !== 'element') {
      return CONTINUE;
    }
    const attr = els[node.tagName];
    if (attr) {
      const { url, assetSrc } = extractAssetSrc(node.properties[attr]);
      if (assetSrc !== undefined) {
        node.properties.dataAssetSrc = assetSrc;
      }
      node.properties[attr] = rewriteUrl(state, url);
    }
    return CONTINUE;
  });
}
