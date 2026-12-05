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
     * Fragment inlining requires server-side section metadata processing.
     */
    version?: number;
    /**
     * Inline header content from nav metadata, falling back to /nav. Default: false.
     */
    inlineHeader?: boolean | 'true' | 'false';
    /**
     * Inline footer content from footer metadata, falling back to /footer. Default: false.
     */
    inlineFooter?: boolean | 'true' | 'false';
    /**
     * Inline fragment blocks with root-relative paths. Default: false.
     * Requires server-side section metadata processing (rendering version 2 or newer,
     * or no explicit version and a site creation date on or after May 1, 2026).
     * Generic link-only paragraphs require /fragments/ in their root-relative path
     * and are normalized to fragment blocks before inlining.
     * Standalone fragment blocks replace their parent section with fragment sections.
     * Shared blocks insert content from all fragment sections, preserving parent section metadata.
     * Shared fragment section wrappers and metadata are discarded; decoration wrappers may differ.
     * Fragments can inline further fragments within the shared occurrence and level limits.
     * Blocks physically nested inside other blocks and links embedded in prose remain client-rendered.
     */
    inlineFragments?: boolean | 'true' | 'false';
  };
}
export interface SiteLimits {
  rendering?: {
    /**
     * Maximum eligible fragment occurrences across the entire page, including sub-fragments. Default: 10.
     * Non-negative integer. Zero leaves all fragments client-rendered. Headers/footer do not count.
     * Null or missing values use the default; supplied values are not validated.
     * Root-page occurrences take priority; sub-fragments use remaining slots. Repeated and failed loads count.
     * Excess blocks remain client-rendered.
     */
    maxFragments?: number;
    /**
     * Maximum fragment inlining levels. Default: 2 (page -> fragment -> sub-fragment).
     * Non-negative integer. Zero leaves all fragments client-rendered.
     * Null or missing values use the default; supplied values are not validated.
     * Deeper references remain client-loadable fragment blocks. Headers/footer do not expand fragments.
     */
    maxFragmentLevels?: number;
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
