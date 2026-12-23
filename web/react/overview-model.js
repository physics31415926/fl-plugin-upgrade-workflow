import {appUrl,request,collectionMessage,exportAvailable,exportProjects} from './overview-data';

// A branch switch or a manual refresh supersedes every earlier read of that card.
export function createOverview(redraw){
  const cards=new Map(),state={readOnly:false,caps:{},error:'',sync:'',feedback:''};
  let disposed=false,loading=false;
  function changed(){if(!disposed)redraw();}
  function fail(card,message){card.exportReadError=true;card.error=message;changed();}
  function accept(card,data){
    if(data.branch&&data.branch!==card.branch)throw new Error('返回的分支与所选分支不一致，请重试');
    if(data.collection?.has_snapshot===false&&card.snapshot) data={...card.snapshot,collection:{...data.collection,has_snapshot:true,cached:true,stale:true}};
    card.options=[...new Set([card.branch,...(data.collection?.has_snapshot===false?card.options:[]),...(data.branches||[])].filter(Boolean))];
    card.data=data;card.snapshot=data.collection?.has_snapshot===false?null:data;card.exportReadError=false;card.error='';card.message=collectionMessage(data);changed();
  }
  async function sessions(card,generation){
    try{const data=await request(appUrl('api/adaptation-tasks',card.project.id));if(generation===card.generation){card.tasks=data.tasks||[];card.taskError='';}}
    catch(error){if(generation===card.generation)card.taskError='任务状态暂不可用：'+error.message;}
    changed();
  }
  async function loadCard(card,refresh=false){
    const generation=card.generation,id=card.project.id,branch=card.branch;
    try{
      const data=refresh?await request(appUrl('api/branch-refresh',id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branch})}):await request(appUrl('api/branch-status',id,branch));
      if(disposed||generation!==card.generation)return;accept(card,data);await sessions(card,generation);
      if(refresh&&!data.collection&&generation===card.generation)card.message='已刷新 · '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
    }catch(error){if(generation===card.generation){fail(card,error.message);card.message=refresh?'刷新未完成，可重试':'分支读取失败，可重试';}}
  }
  async function action(card,branch){
    if(card.busy)return;card.generation++;card.busy=true;
    if(branch!==undefined){Object.assign(card,{branch,snapshot:null,data:null,error:'',tasks:null,taskError:'',exportReadError:false});}
    card.message=branch===undefined?'正在采集最新状态…':'正在读取分支…';changed();
    try{await loadCard(card,branch===undefined);}finally{card.busy=false;changed();}
  }
  async function update(){
    if(loading||disposed)return;loading=true;const revisions=new Map([...cards].map(([id,c])=>[id,c.generation]));
    try{
      const response=await request(appUrl('api/projects-status'));if(disposed)return;
      for(const entry of response.projects||[]){const c=cards.get(entry.id);if(!c||c.busy||revisions.get(entry.id)!==c.generation)continue;
        if(c.project.default_branch!==c.branch){await loadCard(c);continue;}
        if(entry.status){try{accept(c,entry.status);c.tasks=entry.adaptation_tasks||entry.sessions||[];c.taskError='';}catch(error){fail(c,error.message);continue;}}
        if(entry.error)fail(c,entry.error);
      }
      state.sync='已连接 · 页面读取于 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});state.error='';
    }catch(error){for(const c of cards.values())c.exportReadError=true;state.sync='连接中断 · 正在等待重试';state.error=error.message+'；已有采集结果保留。';}
    finally{loading=false;changed();}
  }
  async function initialize(){
    try{const data=await request(appUrl('api/projects'));if(disposed)return;
      state.readOnly=data.read_only===true;
      request(appUrl('api/capabilities')).then(caps=>{state.caps=caps;changed();}).catch(()=>{});
      for(const project of data.projects||[]){const branch=project.default_branch;cards.set(project.id,{project,branch,options:[branch],data:null,snapshot:null,tasks:null,error:'',message:'每 15 秒读取 · 每分钟采集',generation:0,busy:false,exportReadError:false});}
      if(!cards.size)throw new Error('尚未配置监控仓库');changed();await update();
    }catch(e){state.error=e.message;state.sync='监控服务需要处理';changed();}
  }
  function download(){
    try{if(![...cards.values()].some(exportAvailable))throw new Error();globalThis.FLOverviewExport.download(exportProjects(cards),{exportedAt:new Date(),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});state.feedback='已生成 HTML 文件，可直接发送并离线查看。';}
    catch{state.feedback='导出未完成，请确认已有采集结果后重试，或刷新页面。';}changed();
  }
  return {state,cards,initialize,update,action,download,dispose(){disposed=true;}};
}
