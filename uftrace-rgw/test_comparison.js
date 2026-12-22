// Run from the Trace Explorer page in a browser test harness. No recording I/O.
() => {
  const passed=[];
  const assert=(ok,label)=>{if(!ok)throw Error(label);passed.push(label)};
  const trace=(nodes,sources={})=>{
    let clock=0;
    const calls=[];
    function visit([name,kids=[],source_key],parent=null,depth=0){
      const row={name,source_key,depth,parent,start:clock++,self:1};
      const id=calls.push(row)-1;
      for(const c of kids)visit(c,id,depth+1);
      row.end=clock++;
    }
    visit(['root',nodes]);
    return {meta:{name:'test',repository:'/repo',build_id:'build'},sources,debug_locations:{},
      requests:[{tid:12,start:0,duration:clock,calls}]};
  };
  const test=(aa,bb,sources={})=>{
    const a=trace(aa,sources),b=trace(bb,sources);
    const result=compare(a,b,a.requests,b.requests);
    for(const x of result.pathA)if(x.match!==null){
      const y=result.pathB[x.match];
      if(y.match!==x.id||y.kind!==x.kind||x.identity!==y.identity)throw Error('Pairing is not one-to-one');
    }
    return result;
  };
  const calls=(r,side,name)=>r['path'+side].filter(x=>x.name===name);
  const seq=[['a'],['b'],['c']];
  let r=test(seq,seq);
  assert(r.pathA.every(x=>x.kind==='same'&&x.id===x.match),'identical flow');
  r=test([['extraA'],...seq],[...seq,['extraB']]);
  assert(r.pathA[1].kind==='unique'&&r.pathB.at(-1).kind==='unique','both unique sides');
  assert(r.pathA.slice(2).every(x=>x.kind==='same'),'insertion preserves relative order');
  r=test(seq,[['b'],['a'],['c']]);
  assert(r.pathA.map(x=>x.kind).join()==='same,moved,moved,same','sibling inversion');
  r=test([['p',[['inner',[['deep']]]]]],[['q',[['inner',[['deep']]]]]]);
  assert(r.pathA[2].kind==='moved'&&r.pathB[3].kind==='moved','caller path and descendant change');
  r=test([['p',[['foo'],['foo']]],['q',[['foo']]]],[['q',[['foo']]],['p',[['foo'],['foo']]]]);
  assert(calls(r,'A','foo').map(x=>x.match).join()==='4,5,2','repeat matches by caller and occurrence');
  r=test([['f',[['x']]],['f',[['y']]]],[['f',[['y']]],['f',[['x']]]]);
  assert(r.pathA[1].match===3&&r.pathA[1].kind==='moved','child sequence disambiguates repeats');
  r=test([['f'],['f']],[['f']]);
  assert(calls(r,'A','f').every(x=>x.kind==='uncertain'&&x.match===null),'unresolved count imbalance');
  const defs={i:{signature:'void f(int)',file:'rgw.cc',start:1},s:{signature:'void f(string)',file:'rgw.cc',start:8}};
  r=test([['f',[],'i'],['f',[],'s']],[['f',[],'s'],['f',[],'i']],defs);
  assert(r.pathA[1].match===2&&r.pathA[1].kind==='moved','overload order');
  r=test([['f',[],'i']],[['f',[],'s']],defs);
  assert(r.pathA[1].kind==='unique'&&r.pathB[1].kind==='unique','distinct overloads');
  r=test([['f',[],'i'],['f',[],'s']],[['f']],defs);
  assert(r.pathB[1].kind==='uncertain'&&r.pathB[1].match===null,'missing overload evidence');
  r=test([['f',[['f',[['f']]]]]],[['f',[['f',[['f']]]]]]);
  assert(r.pathA.every(x=>x.kind==='same'&&x.match===x.id),'recursive calls');
  return passed;
}
