/*
 * See the NOTICE file distributed with this work for additional
 * information regarding copyright ownership.
 *
 * This is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as
 * published by the Free Software Foundation; either version 2.1 of
 * the License, or (at your option) any later version.
 *
 * This software is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this software; if not, write to the Free
 * Software Foundation, Inc., 51 Franklin St, Fifth Floor, Boston, MA
 * 02110-1301 USA, or see the FSF site: http://www.fsf.org.
 */

// The maximum number of registry queries running at the same time.
const MAX_CONCURRENT_QUERIES = 8;

/**
 * @param {string} registry the registry URL, e.g. "https://registry.npmjs.org"
 * @param {string} name the package name, e.g. "@xwiki/platform-api"
 * @returns {string} the URL of the package metadata on the registry
 */
export function packageUrl(registry, name) {
  // The registry expects the slash of a scoped package name to be encoded.
  return `${registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}`;
}

// The delays before the retries of a registry query failing with a network error, 429 or 5xx, in milliseconds. The
// same as pnpm, so that a registry hiccup does not stop a publication that pnpm itself would survive.
const RETRY_DELAYS = [10000, 60000];

/**
 * Read the versions of a package already published on a registry.
 *
 * @param {string} name the package name
 * @param {string} registry the registry URL
 * @param {function} fetch the fetch function
 * @param {number[]} retryDelays the delays before each retry of a query failing with a network error, 429 or 5xx
 * @returns {Promise<string[]>} the published versions of the package, empty when it has never been
 *   published
 * @throws {Error} when the registry cannot be queried, after the retries
 */
async function readPackageVersions(name, registry, fetch, retryDelays) {
  const url = packageUrl(registry, name);
  for (let attempt = 0; ; attempt++) {
    let response;
    let failure;
    try {
      // The abbreviated metadata is enough to list the versions and much smaller than the full one.
      response = await fetch(url, {headers: {accept: 'application/vnd.npm.install-v1+json'}});
    } catch (error) {
      // Node's fetch hides the network error (DNS, refused connection...) in the cause.
      const reason = error.cause ? `${error.message} (${error.cause.code ?? error.cause.message})` : error.message;
      failure = new Error(`Failed to query [${url}]: ${reason}`, {cause: error});
    }

    if (response?.status === 404) {
      return [];
    }
    if (response?.ok) {
      const {versions = {}} = await response.json();
      return Object.keys(versions);
    }
    failure ??= new Error(`Failed to query [${url}]: HTTP ${response.status}`);
    const retryable = !response || response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= retryDelays.length) {
      throw failure;
    }
    await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
  }
}

/**
 * Read the versions already published on a registry, across all the given packages. Every package
 * is read because the set of packages changes between branches: a package dropped after 18.4 only
 * has 18.4.x versions on the registry, so reading it alone would make an 18.4.x release look like
 * the highest one.
 *
 * @param {string[]} names the names of the packages being published
 * @param {{registry: string, fetch?: function, concurrency?: number, retryDelays?: number[]}} options the registry
 *   to read from, the injectable fetch function, the maximum number of queries running at the same time and the
 *   delays before the retries of a failing query
 * @returns {Promise<string[]>} the versions published for at least one of the packages, empty when
 *   the registry knows none of them
 * @throws {Error} when the registry cannot be queried after the retries, since the dist-tag would then be guessed
 */
export async function readPublishedVersions(names, options) {
  const {registry, fetch = globalThis.fetch, concurrency = MAX_CONCURRENT_QUERIES, retryDelays = RETRY_DELAYS} = options;

  const versions = [];
  const pending = [...names];
  // A fixed number of queries at a time: Node 24's fetch opens one connection per concurrent query, and opening one
  // for each of the ~70 packages at once can exceed the connection timeout on a slow network.
  const workers = Array.from({length: Math.min(concurrency, names.length)}, async () => {
    while (pending.length > 0) {
      versions.push(...await readPackageVersions(pending.shift(), registry, fetch, retryDelays));
    }
  });
  await Promise.all(workers);
  return [...new Set(versions)];
}
