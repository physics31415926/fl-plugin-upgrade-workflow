  export function alignProjects(container){
    const roots=[...container.querySelectorAll('article.project')];
    const selectors=['.project-head','.metrics','.collection','.notice','.table-wrap'];
    for(const root of roots){
      for(const selector of selectors)root.querySelector(selector).style.minHeight='';
      root.querySelector('.table-wrap').style.paddingTop='';
      for(const row of root.querySelectorAll('tbody tr'))row.style.height='';
    }
    if(window.innerWidth<=820||roots.length<2)return;
    const visualRows=new Map();
    for(const root of roots){const top=Math.round(root.getBoundingClientRect().top);if(!visualRows.has(top))visualRows.set(top,[]);visualRows.get(top).push(root);}
    for(const roots of visualRows.values()){
    for(const selector of ['.project-head','.metrics','.collection']){
      const nodes=roots.map(root=>root.querySelector(selector));
      const height=Math.max(...nodes.map(node=>node.getBoundingClientRect().height));
      nodes.forEach(node=>node.style.minHeight=height+'px');
    }
    const wraps=roots.map(root=>root.querySelector('.table-wrap'));
    const top=Math.max(...wraps.map(node=>node.getBoundingClientRect().top));
    wraps.forEach(node=>node.style.paddingTop=(top-node.getBoundingClientRect().top)+'px');
    const groups=new Map();
    roots.forEach(root=>root.querySelectorAll('tbody tr').forEach(row=>{
      const key=row.dataset.backend;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);
    }));
    groups.forEach(rows=>{const height=Math.max(...rows.map(row=>row.getBoundingClientRect().height));rows.forEach(row=>row.style.height=height+'px');});
  }
  }
