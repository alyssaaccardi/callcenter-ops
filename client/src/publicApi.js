// Axios instance for the public candidate application flow. No credentials,
// no 401-to-login interceptor — the whole point of this page is to work for
// users who are NOT signed in.
import axios from 'axios';

const publicApi = axios.create({
  withCredentials: false,
  timeout: 30_000,
});

export default publicApi;
