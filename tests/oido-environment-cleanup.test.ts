import { expect, it } from 'vitest';
import { createOidoEnvironmentAnalyzer } from '../packages/voice-core/src/oido-environment-adapter.ts';

for (const scenario of ['direct-proof','lost-and-reconciled','unconfirmed'] as const) {
  it(`environment raw-audio status requires a matching cleanup receipt: ${scenario}`,async()=>{
    const requests: Array<Record<string,unknown>>=[];
    const analyzer=createOidoEnvironmentAnalyzer({baseUrl:'http://127.0.0.1:1',token:'synthetic',fetchImpl:async(url,options)=>{
      const path=String(url);
      if(path.endsWith('/v1/audio:ingest')) return Response.json({audio_id:'aud_synthetic'});
      if(path.endsWith('/v1/analyses')) return Response.json({analysis_id:'run_synthetic',state:'ready',environment:{events:[]}});
      if(options?.method==='DELETE') {
        if(scenario==='direct-proof') return Response.json({audio_id:'aud_synthetic',lifecycle:'tombstoned'});
        if(scenario==='lost-and-reconciled') throw new Error('synthetic lost response');
        return new Response('{}',{status:503});
      }
      if(path.endsWith('/v1/analyses:cancel-by-key')) {
        requests.push(JSON.parse(String(options?.body)));
        return scenario==='lost-and-reconciled' ? Response.json({temporary_audio_state:'purged'}) : new Response('{}',{status:503});
      }
      throw new Error('unexpected fixture request');
    }});
    const observation=await analyzer({pcm:Buffer.alloc(32000),meta:{callId:'synthetic',captureId:'capture',conversationId:'primary',windowIndex:1,
      from:'2026-12-02T00:00:00Z',to:'2026-12-02T00:00:01Z'}},new AbortController().signal);
    expect(observation.rawAudioPurged).toBe(scenario!=='unconfirmed');
    if(scenario==='direct-proof') expect(requests).toHaveLength(0);
    else {
      expect(requests[0]).toMatchObject({audio_ref:'siren:env_synthetic_capture_1',idempotency_key:'env:synthetic:capture:1'});
      if(scenario==='unconfirmed') expect(requests).toEqual([requests[0],requests[0]]);
    }
  });
}
