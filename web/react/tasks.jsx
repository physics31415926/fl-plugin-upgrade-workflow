import React from 'react';
import {createRoot} from 'react-dom/client';
import {Tasks} from './task-session.jsx';

const params = new URLSearchParams(location.search);
if (params.get('session')?.trim()) {
  createRoot(document.getElementById('root')).render(<Tasks />);
} else {
  const target = new URL('./sessions', location.href);
  if (params.get('project')) target.searchParams.set('project', params.get('project'));
  location.replace(target.href);
}
