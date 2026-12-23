/*
 * Copyright 2023 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import { Modifiers } from './utils/modifiers';

/**
 * Resolved site config from config service. Passed via pipeline state
 * @todo: generate from schema in config service
 */
export interface PipelineSiteConfig {
  contentBusId: string;
  owner: string;
  repo: string;
  ref: string;
  org: string;
  site: string;
  headers: ModifiersSheet;
  metadata: {
    preview: ModifiersSheet;
    live: ModifiersSheet;
  }
  head: {
    html: string;
  }
  cdn?: ProjectCDNConfig;
  access?: SiteAccessConfig;
  features?: SiteFeatures;
  limits?: SiteLimits;
  /**
   * ISO date string of when the site was created
   */
  created?: string;
}
export interface SiteFeatures {
  rendering?: {
    /**
     * Rendering version. Version 2 enables server-side section metadata processing.
     * Without an explicit version, sites created on or after May 1, 2026 enable it.
     */
    version?: number;
    /**
     * Inline the nav (from nav metadata, falling back to /nav) into an empty header.
     * The header gets a data-src attribute with the nav's content path. Default: false.
     * Requires server-side section metadata processing (see version).
     */
    inlineNav?: boolean | 'true' | 'false';
    /**
     * Inline the footer (from footer metadata, falling back to /footer) into an empty footer.
     * The footer gets a data-src attribute with the footer's content path. Default: false.
     * Requires server-side section metadata processing (see version).
     */
    inlineFooter?: boolean | 'true' | 'false';
    /**
     * Inline fragment blocks with root-relative paths. Default: false.
     * Requires server-side section metadata processing (rendering version 2 or newer,
     * or no explicit version and a site creation date on or after May 1, 2026).
     * Generic link-only paragraphs in top-level default content require /fragments/ in their
     * root-relative path and are normalized to fragment blocks before inlining.
     * Fragment links and fragment blocks inside other blocks are left for the client.
     * An inlined fragment block keeps its place and wrapper, gets a data-src attribute
     * with the canonical content path, and contains all sections of the fragment.
     * Failed blocks keep their link and get a data-error attribute instead.
     * Folder-mapped and code-bus resources are not inlined.
     * Relative media URLs are resolved against the fragment's location.
     * Fragment blocks and links inside inlined content, and links embedded in prose,
     * remain client-rendered.
     */
    inlineFragments?: boolean | 'true' | 'false';
  };
}
export interface SiteLimits {
  rendering?: {
    /**
     * Maximum eligible fragment occurrences on the parent page. Default: 10.
     * Non-negative integer. Zero leaves all fragments client-rendered. Headers/footer do not count.
     * Null, missing, or invalid values use the default. Values must be safe integers.
     * Invalid values log at debug level.
     * Repeated and failed loads count. Fragments inside inlined content do not expand.
     * Excess blocks remain client-rendered.
     */
    maxFragments?: number;
  };
}
export interface ModifiersSheet {
  data: Modifiers;
}

/**
 * The CDN config
 */
export interface ProjectCDNConfig {
  prod: FastlyConfig | AkamaiConfig | CloudflareConfig | ManagedConfig;
  live?: {
    /**
     * Sidekick config to override the default preview host. it supports parameters $owner and $repo
     */
    host: string;
  };
  preview?: {
    /**
     * Sidekick config to override the default live host. it supports parameters $owner and $repo
     */
    host: string;
  };
}
/**
 * Production CDN configuration for Fastly
 */
export interface FastlyConfig {
  type: 'fastly';
  /**
   * production host
   */
  host: string;
  /**
   * Route or routes on the CDN that are rendered with Franklin
   */
  route: string | string[];
  /**
   * The Fastly Service ID
   */
  serviceId: string;
  /**
   * A Fastly token for purging
   */
  authToken: string;
}
export interface AkamaiConfig {
  type: 'akamai';
  /**
   * production host
   */
  host: string;
  /**
   * Route or routes on the CDN that are rendered with Franklin
   */
  route: string | string[];
  endpoint: string;
  clientSecret: string;
  clientToken: string;
  accessToken: string;
}
export interface CloudflareConfig {
  type: 'cloudflare';
  /**
   * production host
   */
  host: string;
  /**
   * Route or routes on the CDN that are rendered with Franklin
   */
  route: string | string[];
  origin: string;
  plan: string;
  zoneId: string;
  apiToken: string;
}
export interface ManagedConfig {
  type: 'managed';
  /**
   * production host
   */
  host: string;
  /**
   * Route or routes on the CDN that are rendered with Franklin
   */
  route: string | string[];
}
export interface SiteAccessConfig {
  preview?: AccessConfig;
  live?: AccessConfig;
}
/**
 * Access config specific to preview content
 */
export interface AccessConfig {
  /**
   * The email glob of the users that are allowed.
   */
  allow: string[];
  /**
   * the id of the API key(s). this is used to validate the API KEYS and allows to invalidate them.
   */
  apiKeyId: string[];
}
