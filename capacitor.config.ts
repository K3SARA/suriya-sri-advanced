import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.suriyasriholdings.distributor',
  appName: 'Suriya Sri Holdings',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    cleartext: true
  },
  plugins: {
    Network: {}
  }
};

export default config;

