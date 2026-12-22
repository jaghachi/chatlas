import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@xyflow/react/dist/style.css'
import App from './App'
import './App.css'
import type { ChatlasBridge } from '../../core/contracts'

declare global {
  interface Window { chatlas: ChatlasBridge }
}

createRoot(document.getElementById('root')!).render(<App />)
