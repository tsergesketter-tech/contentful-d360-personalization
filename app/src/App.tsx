import { locations } from '@contentful/app-sdk';
import { useSDK } from '@contentful/react-apps-toolkit';
import ConfigScreen from './locations/ConfigScreen';
import Page from './locations/Page';
import PointField from './locations/PointField';

const LOCATION_TO_COMPONENT: Record<string, () => JSX.Element> = {
  [locations.LOCATION_APP_CONFIG]: ConfigScreen,
  [locations.LOCATION_PAGE]: Page,
  [locations.LOCATION_ENTRY_FIELD]: PointField,
};

const App = () => {
  const sdk = useSDK();
  const entry = Object.entries(LOCATION_TO_COMPONENT).find(([location]) => sdk.location.is(location));
  const Component = entry?.[1] ?? Page;
  return <Component />;
};

export default App;
