import { domMax } from "framer-motion";

// Loaded on demand by LazyMotion wrappers that run layout animations
// (layout/layoutId need domMax); keeps the runtime out of initial bundles.
export default domMax;
