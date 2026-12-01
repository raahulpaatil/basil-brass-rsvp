/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ['xlsx'],
  // Demo build: ask search engines not to index or cache any page (JSON API routes are left exactly as they are).
  async headers() {
    return [{ source: '/((?!api/).*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' }] }];
  },
};
export default nextConfig;
