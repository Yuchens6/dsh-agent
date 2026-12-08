// Safe local configuration verification; does not contact the model or render slides.
import {loadVisualModel} from "../dist/visual-model.js";
try {
  const model=await loadVisualModel(process.env.PPTAGENT_MULTIMODAL_CONFIG,true);
  console.log(JSON.stringify({configured:true,model:model.model,endpoint:model.endpoint,
    apiKeyConfigured:!!model.apiKey,consumer:"PPTAgent native visual.review_images",liveModelTest:false},null,2));
}catch{console.error("PPTAgent visual configuration invalid or unavailable; check .env.multimodal locally.");process.exitCode=1;}
