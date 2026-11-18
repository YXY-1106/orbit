import type { OrbitApi } from './index'

declare global {
  interface Window {
    orbit: OrbitApi
  }
}

export {}
