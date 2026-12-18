import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@xyflow/react/dist/style.css'
import App from './App'
import './App.css'
import type { Bridge } from '../../core/contracts'

declare global {
  interface Window { chatvas: Bridge }
}

createRoot(document.getElementById('root')!).render(<App />)
