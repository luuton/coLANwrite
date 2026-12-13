import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'io.github.luuton.colanwrite',
  appName: 'coLANwrite',
  webDir: 'packages/client/dist',
  android: {
    allowMixedContent: false,
  },
}

export default config
