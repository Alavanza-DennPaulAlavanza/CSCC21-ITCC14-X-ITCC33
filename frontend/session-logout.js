/* Shared logout transport. Does not read or modify browser storage. */
(function(root){
  async function revokeSession(base, access, refresh, fetcher=fetch) {
    const post=async(path,token,body)=>{
      const response=await fetcher(`${base}${path}`,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body),cache:'no-store',signal:AbortSignal.timeout(8000)});
      const data=await response.json().catch(()=>({}));
      return {response,data};
    };
    try {
      let result=access?await post('/api/auth/logout',access,{}):null;
      if ((!result||result.response.status===401)&&refresh) {
        const renewed=await post('/api/auth/refresh',null,{refresh_token:refresh});
        if(renewed.response.ok&&renewed.data.access_token)result=await post('/api/auth/logout',renewed.data.access_token,{});
      }
      return {confirmed:!!(result?.response.ok&&result.data.success===true)};
    }catch(_){return {confirmed:false};}
  }
  if(typeof module==='object'&&module.exports)module.exports={revokeSession};
  else root.acsRevokeSession=revokeSession;
})(typeof window==='undefined'?globalThis:window);
