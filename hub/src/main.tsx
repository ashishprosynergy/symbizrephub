import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { registerWorker } from './tools/PhoneAlerts';
import { watchErrors } from './errors';

watchErrors();

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
// Shows phone notifications for private messages (once someone switches them on)
window.addEventListener('load', () => { registerWorker(); });
