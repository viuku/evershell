// limit.ts 里取 IP、换算网络的几个纯函数。限流规则本身在 app.test.ts、admin.test.ts 里按接口测。

import { describe, expect, it } from 'vitest';
import { isPrivate, networkOf, proxiedClientIp } from '../src/limit.ts';

describe('networkOf', () => {
  it('IPv4 原样', () => {
    expect(networkOf('203.0.113.9')).toBe('203.0.113.9');
    expect(networkOf(' 10.0.0.1 ')).toBe('10.0.0.1');
  });

  it('IPv6 取 /64 前缀，写法不同的同一个地址结果一样', () => {
    expect(networkOf('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:DB8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(networkOf('::1')).toBe('0:0:0:0::/64');
    expect(networkOf('fe80::1%en0')).toBe('fe80:0:0:0::/64');
    expect(networkOf('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
  });

  it('::ffff: 开头的映射地址按 IPv4', () => {
    expect(networkOf('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(networkOf('::FFFF:c000:201')).toBe('192.0.2.1');
    expect(networkOf('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1');
  });

  it('拿不到给空串；认不出的都归成同一个 ?', () => {
    expect(networkOf(undefined)).toBe('');
    expect(networkOf(null)).toBe('');
    expect(networkOf('')).toBe('');
    for (const junk of ['unknown', '1.2.3.256', '1.2.3', '1::2::3', '1:2:3:4:5:6:7:8:9', '12345::', ':1', '1.2.3.4::', 'g::1']) {
      expect(networkOf(junk), junk).toBe('?');
    }
  });
});

describe('isPrivate', () => {
  it('本机、内网、链路本地地址', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '::1', '::ffff:127.0.0.1', '::ffff:172.17.0.1', 'fd00::1', 'fc00::1', 'fe80::1%eth0']) {
      expect(isPrivate(ip), ip).toBe(true);
    }
  });

  it('公网地址和认不出的都不算', () => {
    for (const ip of ['172.15.0.1', '172.32.0.1', '8.8.8.8', '203.0.113.9', '2001:db8::1', '::ffff:8.8.8.8', '::', 'junk', '']) {
      expect(isPrivate(ip), ip).toBe(false);
    }
  });
});

describe('proxiedClientIp', () => {
  it('对端是公网地址时不看 X-Forwarded-For', () => {
    expect(proxiedClientIp('203.0.113.9', '1.1.1.1')).toBe('203.0.113.9');
    expect(proxiedClientIp('2001:db8::1', '1.1.1.1')).toBe('2001:db8::1');
  });

  it('对端是本机或内网（反向代理）时用最右边一项：客户端伪造的在它左边', () => {
    expect(proxiedClientIp('127.0.0.1', '6.6.6.6, 198.51.100.7')).toBe('198.51.100.7');
    expect(proxiedClientIp('::ffff:172.17.0.1', ['6.6.6.6', '198.51.100.7'])).toBe('198.51.100.7');
    expect(proxiedClientIp('::1', '2001:db8::7')).toBe('2001:db8::7');
  });

  it('去掉代理带上的端口', () => {
    expect(proxiedClientIp('127.0.0.1', '198.51.100.7:51234')).toBe('198.51.100.7');
    expect(proxiedClientIp('127.0.0.1', '[2001:db8::1]:443')).toBe('2001:db8::1');
  });

  it('没有这个头、或者是空的时用对端地址；对端拿不到时给 undefined', () => {
    expect(proxiedClientIp('127.0.0.1', undefined)).toBe('127.0.0.1');
    expect(proxiedClientIp('127.0.0.1', ' , ')).toBe('127.0.0.1');
    expect(proxiedClientIp(undefined, '1.1.1.1')).toBeUndefined();
  });
});
