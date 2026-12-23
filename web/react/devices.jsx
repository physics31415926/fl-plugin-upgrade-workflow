import React, {useEffect,useReducer,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createFleet} from './devices-model';
import {FleetPage} from './devices-page';

function Devices(){
  const [,redraw]=useReducer(n=>n+1,0),passwordInput=useRef(null);
  const [f]=useState(()=>createFleet(redraw,passwordInput));
  useEffect(()=>{
    globalThis.initTopbarActions?.();
    const foreground=()=>{if(!document.hidden)f.tick(true)};
    f.initialize();const timer=setInterval(()=>f.tick(),3000);
    document.addEventListener('visibilitychange',foreground);
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',foreground);f.dispose();};
  },[f]);
  return <FleetPage {...{f,passwordInput}}/>;
}
createRoot(document.getElementById('devices-root')).render(<Devices/>);
