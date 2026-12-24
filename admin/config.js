// এই ফাইলটি GitHub Actions (admin-pages.yml) deploy এর সময় Secrets থেকে overwrite করে।
// লোকালি টেস্ট করতে নিচের মান বসান। (Firebase web config গোপন নয়; নিরাপত্তা Firestore Rules এ।)
export const CFG = {
  firebase: {
    apiKey: "AIzaSyCaCP6RjczZojq614RtzsLieQbazetYoAo",
    authDomain: "csm-musics.firebaseapp.com",
    projectId: "csm-musics",
    appId: "1:622685164267:web:a68f5264ef31a7fd7d24ae"
  },
  cloudinaryCloudName: "",
  cloudinaryUploadPreset: "",
  // push-notify-worker/ ডিপ্লয় করার পর তার URL — GitHub Secret NOTIFY_WORKER_URL থেকে deploy-এর সময় বসে
  notifyWorkerUrl: "https://csm-music-notify.csm-mohasin.workers.dev",
  notifyWorkerBackupUrl: ""
};
