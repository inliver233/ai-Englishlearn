import type {NextConfig} from 'next';

const BACKEND_ORIGIN = process.env.BACKEND_ORIGIN || 'http://127.0.0.1:4000';

const nextConfig: NextConfig = {
  /* config options here */
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  allowedDevOrigins: ['http://10.21.250.55:9002', 'http://192.168.0.101:9002', 'http://localhost:9002'],
  async rewrites() {
    // 把前端 /backend-api/* 透传到后端，避开浏览器系统代理
    // 前端 api-client 会拼出 /backend-api/api/auth/login，这里转成 http://127.0.0.1:4000/api/auth/login
    return [
      {
        source: '/backend-api/:path*',
        destination: `${BACKEND_ORIGIN}/:path*`,
      },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'placehold.co',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'picsum.photos',
        port: '',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
