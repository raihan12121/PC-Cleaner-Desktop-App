import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/index.css';

import { applyDriveWatch, readDriveWatch } from './driveWatch';

void applyDriveWatch(readDriveWatch()).catch(error => console.warn('Drive monitoring unavailable', error));

const root = createRoot(document.getElementById('root') as HTMLElement);
root.render(
    <React.StrictMode>
        <App />
    </React.StrictMode>
);
