import { runDesktop } from './app'
import { Ollama } from './providers/ollama'

runDesktop(new Ollama())
