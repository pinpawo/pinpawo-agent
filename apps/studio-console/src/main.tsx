import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import './automations/automations.css';

const root = document.getElementById('root');
if (!root) throw new Error('Studio Console root element is missing.');
createRoot(root).render(<StrictMode><App /></StrictMode>);
