import { lookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';

import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';

import { ServiceUnavailableError, ValidationError } from '../../lib/app_error.js';
import type { McpEndpointPolicy, McpOriginPolicy } from '../mcp_discovery_interface.js';
import type { McpEgressOriginLookup } from '../repositories/mcp_egress_origin_repository_interface.js';

const MAX_ORIGIN_LENGTH = 512;

export class McpEgressPolicy implements McpEndpointPolicy, McpOriginPolicy {
  constructor(private readonly approvals: McpEgressOriginLookup, private readonly allow_loopback: boolean) {}

  async requireEndpoint(endpoint: string): Promise<URL> {
    const url = URL.parse(endpoint);
    if (!url || url.href.length > 2048 || url.username || url.password ||
        url.href.includes('?') || url.href.includes('#') ||
        !this.isAllowedDestination(url) || !(await this.isApproved(url.origin))) {
      throw new ValidationError('MCP endpoint is outside the configured egress policy');
    }
    return url;
  }

  requireOrigin(origin: string): void {
    const url = URL.parse(origin);
    if (!url || origin.length > MAX_ORIGIN_LENGTH || url.origin !== origin || !this.isAllowedDestination(url)) {
      throw new ValidationError('MCP origin must be an exact origin permitted by the egress policy');
    }
  }

  createDispatcher(): Agent {
    return new Agent({
      connections: 2,
      connect: {
        rejectUnauthorized: true,
        lookup: (hostname, options, callback) => {
          lookup(hostname, { all: true, family: options.family, hints: options.hints }, (error, addresses) => {
            this.completeLookup(error, addresses, options.all === true, callback);
          });
        },
      },
    });
  }

  private async isApproved(origin: string): Promise<boolean> {
    try {
      return await this.approvals.isOriginEnabled(origin);
    } catch (cause) {
      throw new ServiceUnavailableError('MCP egress approval is unavailable', { cause });
    }
  }

  private isAllowedDestination(url: URL): boolean {
    if (this.allow_loopback && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
      return url.protocol === 'http:' || url.protocol === 'https:';
    }
    return url.protocol === 'https:' && url.hostname.includes('.') && !url.hostname.includes('*') &&
      isIP(url.hostname) === 0 && !url.hostname.startsWith('[');
  }

  private completeLookup(
    error: NodeJS.ErrnoException | null,
    addresses: LookupAddress[],
    all: boolean,
    callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void {
    const first = addresses?.[0];
    if (error || !first || addresses.some((entry) => !McpEgressPolicy.isPublicAddress(entry.address))) {
      callback(new Error('MCP destination resolution rejected'), '');
      return;
    }
    // The socket receives these same checked addresses, with no second DNS lookup.
    if (all) {
      callback(null, addresses);
      return;
    }
    callback(null, first.address, first.family);
  }

  static isPublicAddress(value: string): boolean {
    const address = ipaddr.parse(value);
    if (address instanceof ipaddr.IPv6 && !address.match(new ipaddr.IPv6([0x2000, 0, 0, 0, 0, 0, 0, 0]), 3)) {
      return false;
    }
    return value !== '168.63.129.16' && address.range() === 'unicast';
  }
}
