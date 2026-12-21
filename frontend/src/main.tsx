import { createRoot } from 'react-dom/client'
import { Provider } from '@radix-ui/react-tooltip'
import App from './App'
import './styles/index.css'

createRoot(document.getElementById('app')!).render(
  <Provider delayDuration={350}>
    <App />
  </Provider>,
)
