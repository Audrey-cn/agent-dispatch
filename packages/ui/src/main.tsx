import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';
import './workspace.css';
import './console.css';
import './route-detail.css';
import './inspector.css';
import './capabilities.css';
import './research.css';
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
