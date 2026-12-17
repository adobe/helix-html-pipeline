/*
 * Copyright 2022 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
/* eslint-env mocha */
import assert from 'assert';
import { Modifiers } from '../../src/utils/modifiers.js';
import { PipelineRequest, PipelineResponse, PipelineState } from '../../src/index.js';
import setCustomResponseHeaders from '../../src/steps/set-custom-response-headers.js';

const TEST_HEADERS = {
  '/news/**': [
    {
      key: 'Access-Control-Allow-Origin',
      value: '*',
    },
    {
      key: 'access-control-request-method',
      value: 'DELETE',
    },
  ],
  '/spa/**': [
    {
      key: 'Access-Control-Allow-Origin',
      value: 'https://www.adobe.com, https://localhost:3000',
    },
  ],
  '/special/**': [
    {
      key: 'Access-Control-Allow-Origin',
      value: '/https://[a-z]+.adobe.com/, /https?://localhost(:\\d+)?/',
    },
  ],
  '/ugly/**': [
    {
      key: 'x-very-long',
      value: '0123456789abcdef'.repeat(1024 * 5), // 80k,
    },
    {
      key: 'x-very-special',
      value: 'おはいおう\n(good morning)',
    },
  ],
  '/blog/**': [
    {
      key: 'Access-Control-Allow-Origin',
      value: 'https://www.adobe.com',
    },
    {
      key: 'x-foo-bar',
      value: '86400',
    },
    {
      key: 'access-control-request-method',
      value: 'PUT',
    },
  ],
  '/**': [
    {
      key: 'Link',
      value: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    },
    {
      key: 'Content-Encoding',
      value: 'gzip',
    },
  ],
};

const DEFAULT_CONFIG = {
  contentBusId: 'foo-id',
  owner: 'owner',
  repo: 'repo',
  ref: 'main',
};

const DEFAULT_STATE = (path = '/') => {
  const state = new PipelineState({
    org: 'org',
    site: 'site',
    partition: 'preview',
    config: DEFAULT_CONFIG,
    log: console,
    ref: 'ref',
    path,
  });
  state.headers = new Modifiers(TEST_HEADERS);
  return state;
};

describe('Set custom response headers', () => {
  it('promotes only supported CUG metadata and removes it from page metadata', () => {
    const state = DEFAULT_STATE('/blog/page');
    state.content.meta = {
      page: {
        'http-x-aem-cug-required': 'false',
        'http-x-aem-cug-groups': 'gold,silver',
        'http-x-aem-cug-login-path': '/login',
        'http-x-error': 'not allowed',
        'http-content-type': 'not allowed',
        description: 'keep me',
      },
    };
    state.headers = new Modifiers({
      '/**': [{ key: 'x-aem-cug-required', value: 'true' }],
    });
    const res = new PipelineResponse();
    setCustomResponseHeaders(state, new PipelineRequest('https://localhost'), res);
    assert.deepStrictEqual(Object.fromEntries(res.headers), {
      'x-aem-cug-required': 'false',
      'x-aem-cug-groups': 'gold,silver',
      'x-aem-cug-login-path': '/login',
    });
    assert.deepStrictEqual(state.content.meta.page, {
      'http-x-error': 'not allowed',
      'http-content-type': 'not allowed',
      description: 'keep me',
    });
  });

  it('matches metadata against the original path and applies mapped metadata overrides', () => {
    const state = DEFAULT_STATE('/target.json');
    state.info.unmappedPath = '/original.json';
    state.metadata = new Modifiers({
      '/original.json': [
        { key: 'HTTP-X-AEM-CUG-REQUIRED', value: 'true' },
        { key: 'http-x-aem-cug-groups', value: 'gold' },
        { key: 'http-x-aem-cug-login-path', value: '/login' },
      ],
      '/target.json': [{ key: 'http-x-aem-cug-required', value: 'false' }],
    });
    state.mappedMetadata = new Modifiers({
      '/original.json': [{ key: 'http-x-aem-cug-groups', value: 'silver' }],
    });
    const res = new PipelineResponse();
    setCustomResponseHeaders(state, new PipelineRequest('https://localhost'), res);
    assert.strictEqual(res.headers.get('x-aem-cug-required'), 'true');
    assert.strictEqual(res.headers.get('x-aem-cug-groups'), 'silver');
    assert.strictEqual(res.headers.get('x-aem-cug-login-path'), '/login');
  });

  it('sanitizes and limits promoted values using the custom header rules', () => {
    const state = DEFAULT_STATE('/page');
    state.content.meta = {
      page: {
        'http-x-aem-cug-required': 'true\r\n',
        'http-x-aem-cug-groups': 'g'.repeat(80 * 1024),
      },
    };
    const res = new PipelineResponse();
    setCustomResponseHeaders(state, new PipelineRequest('https://localhost'), res);
    assert.strictEqual(res.headers.get('x-aem-cug-required'), 'true');
    assert.strictEqual(res.headers.get('x-aem-cug-groups').length, 64 * 1024);
  });

  it('does not promote empty or explicitly cleared metadata values', () => {
    const state = DEFAULT_STATE('/page');
    state.metadata = new Modifiers({
      '/**': [
        { key: 'http-x-aem-cug-required', value: '' },
        { key: 'http-x-aem-cug-groups', value: '""' },
      ],
    });
    const res = new PipelineResponse();
    setCustomResponseHeaders(state, new PipelineRequest('https://localhost'), res);
    assert.strictEqual(res.headers.get('x-aem-cug-required'), undefined);
    assert.strictEqual(res.headers.get('x-aem-cug-groups'), undefined);
  });

  it('sets custom response header with link', () => {
    const state = DEFAULT_STATE();
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost');
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('does not set link header on .plain', () => {
    const state = DEFAULT_STATE('/index.plain.html');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost');
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {});
  });

  it('does not set link header on non html', () => {
    const state = DEFAULT_STATE('/foo.json');
    state.type = 'json';
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost');
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {});
  });

  it('truncates long values at 64k and sanitizes invalid chars', () => {
    const state = DEFAULT_STATE('/ugly/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost', {
      headers: {
        origin: 'https://blog.example.com',
      },
    });
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'x-very-long': '0123456789abcdef'.repeat(1024 * 4),
      'x-very-special': '(good morning)',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });
});

describe('Set access-control-allow-origin header', () => {
  it('sets the access-control-origin to *', () => {
    const state = DEFAULT_STATE('/news/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost');
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'access-control-allow-origin': '*',
      'access-control-request-method': 'DELETE',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('sets the access-control-origin to a static host', () => {
    const state = DEFAULT_STATE('/blog/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost');
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'access-control-allow-origin': 'https://www.adobe.com',
      'access-control-request-method': 'PUT',
      'x-foo-bar': '86400',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('sets the access-control-origin to the origin that matches', () => {
    const state = DEFAULT_STATE('/spa/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost', {
      headers: {
        origin: 'https://localhost:3000',
      },
    });
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'access-control-allow-origin': 'https://localhost:3000',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('sets the access-control-origin to the origin that matches the regexp', () => {
    const state = DEFAULT_STATE('/special/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost', {
      headers: {
        origin: 'https://blog.adobe.com',
      },
    });
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'access-control-allow-origin': 'https://blog.adobe.com',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('sets the access-control-origin to the origin that matches the 2nd regexp', () => {
    const state = DEFAULT_STATE('/special/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost', {
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      'access-control-allow-origin': 'http://localhost:3000',
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });

  it('omits the access-control-origin if no match', () => {
    const state = DEFAULT_STATE('/special/');
    const res = new PipelineResponse();
    const req = new PipelineRequest('https://localhost', {
      headers: {
        origin: 'https://blog.example.com',
      },
    });
    setCustomResponseHeaders(state, req, res);
    assert.deepStrictEqual(Object.fromEntries(res.headers.entries()), {
      link: '</scripts/scripts.js>; rel=modulepreload; as=script; crossorigin=use-credentials',
    });
  });
});
