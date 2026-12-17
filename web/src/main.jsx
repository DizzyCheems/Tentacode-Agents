import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import './mappage.css';
import './cards.css';
import './flow.css';
import './lanes.css';
import './crew.css';
import './code.css';
import './loop.css';
import './audit.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
